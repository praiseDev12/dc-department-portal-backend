import { Member } from '../models/Member.js';
import { RosterEvent } from '../models/RosterEvent.js';

const DEFAULT_TIMEZONE = 'Africa/Lagos';

const getMonthDates = (month) => {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);

  if (!match) {
    throw new Error('Month must use YYYY-MM format, e.g. 2026-10.');
  }

  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();

  return Array.from(
    { length: daysInMonth },
    (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`,
  );
};

const getDayOfWeek = (date) => {
  const [year, month, day] = date.split('-').map(Number);

  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
};

const timeToMinutes = (time) => {
  if (!time) return null;

  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);

  if (!match) {
    throw new Error(`Invalid time "${time}". Use HH:mm.`);
  }

  return Number(match[1]) * 60 + Number(match[2]);
};

const hasTimeOverlap = (first, second) => {
  const firstStart = timeToMinutes(first.startTime);
  const secondStart = timeToMinutes(second.startTime);

  // When no end time is configured, assume a one-hour duty.
  const firstEnd = first.endTime
    ? timeToMinutes(first.endTime)
    : firstStart + 60;

  const secondEnd = second.endTime
    ? timeToMinutes(second.endTime)
    : secondStart + 60;

  return firstStart < secondEnd && secondStart < firstEnd;
};

const shuffle = (items) => {
  const result = [...items];

  for (let index = result.length - 1; index > 0; index -= 1) {
    const randomIndex = Math.floor(Math.random() * (index + 1));

    [result[index], result[randomIndex]] = [result[randomIndex], result[index]];
  }

  return result;
};

const createRoleSlots = (item) => {
  if (!item.rolesEnabled || !item.roles?.length) {
    return Array.from({ length: item.membersNeeded }, () => ({
      roleId: null,
      roleName: '',
    }));
  }

  const roles = [...item.roles].sort((a, b) => (a.order || 0) - (b.order || 0));

  return Array.from({ length: item.membersNeeded }, (_, index) => {
    const role = roles[index];

    return role
      ? {
          roleId: role._id || null,
          roleName: role.name,
        }
      : {
          roleId: null,
          roleName: '',
        };
  });
};

const getRoleRotationScore = ({ memberId, roleName, previousRoleByMember }) => {
  if (!roleName) return 0;

  const previousRole = previousRoleByMember.get(memberId);

  if (!previousRole) return 0;

  return previousRole === roleName.trim().toLowerCase() ? 1 : 0;
};

const createOccurrence = ({ item, date, templateDutyId = null }) => ({
  templateDutyId,
  eventName: item.name,
  date,
  startTime: item.startTime,
  endTime: item.endTime || null,
  location: item.location || '',
  membersNeeded: item.membersNeeded,
  rolesEnabled: item.rolesEnabled !== false,
  assignments: [],
  needsAttention: false,
  shortageCount: 0,
});

export const generateRosterOccurrences = async ({
  template,
  month,
  departmentId,
  unitId,
  timezone = DEFAULT_TIMEZONE,
  existingOccurrences = [],
}) => {
  try {
    if (!template) {
      throw new Error('A roster template is required.');
    }

    if (!departmentId || !unitId) {
      throw new Error('Department and unit are required.');
    }

    const dates = getMonthDates(month);
    const firstDate = dates[0];
    const lastDate = dates[dates.length - 1];

    /*
     * IMPORTANT:
     * Always fetch ALL active members in the unit.
     *
     * Previous month's assignments do not affect who is
     * eligible for this month's roster.
     */
    const members = await Member.find({
      department: departmentId,
      unit: unitId,
      status: 'active',
    })
      .select('_id fullName')
      .lean();

    if (!members.length) {
      throw new Error('No active members were found in this unit.');
    }

    const duties = (template.duties || [])
      .filter((duty) => duty.active !== false)
      .sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime));

    if (!duties.length) {
      throw new Error('The roster template has no active duties.');
    }

    /*
     * Load events that overlap any day in the selected month.
     */
    const events = await RosterEvent.find({
      department: departmentId,
      unit: unitId,
      template: template._id,
      active: true,
      startDate: { $lte: lastDate },
      endDate: { $gte: firstDate },
    }).lean();

    /*
     * Build candidates first so recurring duties and event
     * duties can be assigned together in chronological order.
     */
    const candidates = [];

    for (const date of dates) {
      const dayOfWeek = getDayOfWeek(date);

      for (const duty of duties) {
        if (duty.dayOfWeek !== dayOfWeek) {
          continue;
        }

        candidates.push({
          date,
          startTime: duty.startTime,
          occurrence: createOccurrence({
            item: duty,
            date,
            templateDutyId: duty._id,
          }),
          item: duty,
        });
      }
    }

    /*
     * Add event-based duties.
     */
    for (const event of events) {
      for (const date of dates) {
        if (date < event.startDate || date > event.endDate) {
          continue;
        }

        candidates.push({
          date,
          startTime: event.startTime,
          occurrence: {
            ...createOccurrence({
              item: event,
              date,
              templateDutyId: null,
            }),
            eventId: event._id,
          },
          item: event,
        });
      }
    }

    /*
     * Process all duties chronologically.
     */
    candidates.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        timeToMinutes(a.startTime) - timeToMinutes(b.startTime),
    );

    /*
     * Every active member starts the new month with
     * ZERO assignments.
     *
     * We intentionally do NOT populate these values from
     * existingOccurrences.
     *
     * This means:
     *
     * November:
     * John = 5 assignments
     * Peter = 3 assignments
     *
     * December starts:
     * John = 0
     * Peter = 0
     *
     * Everyone gets a fresh start every month.
     */
    const memberCounts = new Map(
      members.map((member) => [String(member._id), 0]),
    );

    /*
     * These maps track assignments generated during
     * THIS month's roster only.
     */
    const lastAssignedDate = new Map();
    const previousRoleByMember = new Map();

    /*
     * Tracks assignments already created during this
     * month's generation so overlapping duties can be
     * prevented.
     */
    const assignedSlots = [];

    /*
     * existingOccurrences is intentionally not used here.
     *
     * Previous month's assignments must not affect the
     * new month's member selection, assignment balance,
     * role rotation, or availability.
     *
     * We keep the parameter in the function signature for
     * backwards compatibility with existing callers.
     */
    void existingOccurrences;

    const occurrences = [];

    /*
     * Generate assignments for every candidate duty.
     */
    for (const candidate of candidates) {
      const occurrence = candidate.occurrence;

      const roleSlots = createRoleSlots(candidate.item);

      for (const slot of roleSlots) {
        /*
         * Find all active members who are eligible for
         * this particular assignment.
         */
        const eligibleMembers = members.filter((member) => {
          const memberId = String(member._id);

          /*
           * A member cannot fill two positions in the
           * same occurrence.
           */
          if (
            occurrence.assignments.some(
              (assignment) => String(assignment.member) === memberId,
            )
          ) {
            return false;
          }

          /*
           * Prevent overlapping assignments when the
           * template setting requires it.
           */
          if (template.settings?.avoidOverlappingAssignments !== false) {
            const hasConflict = assignedSlots.some(
              (assignment) =>
                assignment.memberId === memberId &&
                assignment.date === occurrence.date &&
                hasTimeOverlap(assignment, occurrence),
            );

            if (hasConflict) {
              return false;
            }
          }

          return true;
        });

        /*
         * No eligible member means the occurrence has
         * a shortage.
         */
        if (!eligibleMembers.length) {
          occurrence.needsAttention = true;
          occurrence.shortageCount += 1;

          continue;
        }

        /*
         * Randomise ties first.
         *
         * Then:
         *
         * 1. Prefer role rotation.
         * 2. Prefer members with fewer assignments
         *    during THIS month.
         * 3. Prefer members who were assigned longer ago
         *    during THIS month.
         */
        const rankedMembers = shuffle(eligibleMembers).sort((a, b) => {
          /*
           * Role rotation.
           *
           * A member who did NOT perform this role
           * previously during this month's generation
           * gets priority.
           */
          if (template.settings?.rotateRoles !== false) {
            const aRoleScore = getRoleRotationScore({
              memberId: String(a._id),
              roleName: slot.roleName,
              previousRoleByMember,
            });

            const bRoleScore = getRoleRotationScore({
              memberId: String(b._id),
              roleName: slot.roleName,
              previousRoleByMember,
            });

            if (aRoleScore !== bRoleScore) {
              return aRoleScore - bRoleScore;
            }
          }

          /*
           * Assignment balancing.
           *
           * IMPORTANT:
           * memberCounts only contains assignments
           * generated during the current month.
           */
          if (template.settings?.balanceAssignments !== false) {
            const countDifference =
              memberCounts.get(String(a._id)) - memberCounts.get(String(b._id));

            if (countDifference !== 0) {
              return countDifference;
            }
          }

          /*
           * If assignment counts are equal, prefer the
           * member whose most recent assignment was
           * further in the past.
           */
          const aLastDate = lastAssignedDate.get(String(a._id)) || '';

          const bLastDate = lastAssignedDate.get(String(b._id)) || '';

          return aLastDate.localeCompare(bLastDate);
        });

        const selectedMember = rankedMembers[0];

        const selectedId = String(selectedMember._id);

        /*
         * Add the assignment.
         */
        occurrence.assignments.push({
          member: selectedMember._id,
          roleId: slot.roleId,
          roleName: slot.roleName,
          manuallyAssigned: false,
          notificationStatus: {
            dayBefore: 'pending',
            sameDay: 'pending',
          },
        });

        /*
         * IMPORTANT:
         * Increment this month's assignment count.
         *
         * Without this, balanceAssignments cannot
         * properly distribute assignments across all
         * active members.
         */
        memberCounts.set(selectedId, memberCounts.get(selectedId) + 1);

        /*
         * Remember when this member was last assigned
         * during this month's generation.
         */
        lastAssignedDate.set(selectedId, occurrence.date);

        /*
         * Remember the role this member performed most
         * recently during this month's generation.
         */
        if (slot.roleName) {
          previousRoleByMember.set(
            selectedId,
            slot.roleName.trim().toLowerCase(),
          );
        }

        /*
         * Record the assignment so overlapping duties
         * can be detected later in the month.
         */
        assignedSlots.push({
          memberId: selectedId,
          date: occurrence.date,
          startTime: occurrence.startTime,
          endTime: occurrence.endTime,
        });
      }

      occurrences.push(occurrence);
    }

    return {
      month,
      timezone,
      occurrences,
      generatedAt: new Date(),
    };
  } catch (error) {
    console.error('Generate roster occurrences error:', error);

    throw error;
  }
};
