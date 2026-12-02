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
     * Get ALL active members in the unit.
     *
     * Every active member starts the new month
     * with zero assignments.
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
     * Load events that overlap any day in the
     * selected month.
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
     * Build all recurring and event candidates first.
     */
    const candidates = [];

    /*
     * Recurring template duties.
     */
    for (const date of dates) {
      const dayOfWeek = getDayOfWeek(date);

      for (const duty of duties) {
        if (duty.dayOfWeek !== dayOfWeek) {
          continue;
        }

        candidates.push({
          date,
          startTime: duty.startTime,

          /*
           * This identifies all occurrences of the
           * same recurring duty.
           */
          dutyKey: `template:${String(duty._id)}`,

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
     * Event-based duties.
     */
    for (const event of events) {
      for (const date of dates) {
        if (date < event.startDate || date > event.endDate) {
          continue;
        }

        candidates.push({
          date,
          startTime: event.startTime,

          /*
           * All occurrences of the same event share
           * the same duty key.
           */
          dutyKey: `event:${String(event._id)}`,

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
     * Generate duties chronologically.
     */
    candidates.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        timeToMinutes(a.startTime) - timeToMinutes(b.startTime),
    );

    /*
     * Every active member starts the month with
     * zero assignments.
     */
    const memberCounts = new Map(
      members.map((member) => [String(member._id), 0]),
    );

    /*
     * Tracks the last date each member was assigned
     * ANY duty during this month's generation.
     */
    const lastAssignedDate = new Map();

    /*
     * Tracks the last role each member performed
     * during this month's generation.
     */
    const previousRoleByMember = new Map();

    /*
     * NEW:
     *
     * Tracks when each member last performed each
     * specific duty.
     *
     * Example:
     *
     * template:123:member:456 -> 2026-12-06
     *
     * This is what prevents someone from repeatedly
     * getting the same weekly duty.
     */
    const lastDutyDateByMember = new Map();

    /*
     * Tracks assignments already generated this month.
     *
     * Used to prevent overlapping assignments.
     */
    const assignedSlots = [];

    /*
     * Previous month's occurrences are intentionally
     * NOT used.
     *
     * Every active member gets a fresh start every month.
     *
     * We keep existingOccurrences in the function signature
     * so existing callers do not need to change.
     */
    void existingOccurrences;

    const occurrences = [];

    /*
     * Generate assignments.
     */
    for (const candidate of candidates) {
      const occurrence = candidate.occurrence;

      const roleSlots = createRoleSlots(candidate.item);

      for (const slot of roleSlots) {
        /*
         * Find members who can perform this assignment.
         */
        const eligibleMembers = members.filter((member) => {
          const memberId = String(member._id);

          /*
           * A member cannot take two positions
           * in the same occurrence.
           */
          if (
            occurrence.assignments.some(
              (assignment) => String(assignment.member) === memberId,
            )
          ) {
            return false;
          }

          /*
           * Prevent overlapping assignments.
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
         * Nobody is available for this slot.
         */
        if (!eligibleMembers.length) {
          occurrence.needsAttention = true;
          occurrence.shortageCount += 1;

          continue;
        }

        /*
         * Randomise the candidates first.
         *
         * The random order acts as a tie-breaker after
         * the rotation/balance rules below.
         */
        const shuffledMembers = shuffle(eligibleMembers);

        /*
         * Rank the members.
         *
         * Priority:
         *
         * 1. Has NOT done this specific duty yet.
         * 2. Has gone the longest since doing this duty.
         * 3. Has fewer total assignments this month.
         * 4. Has gone the longest since any assignment.
         * 5. Random shuffle breaks remaining ties.
         */
        const rankedMembers = shuffledMembers.sort((a, b) => {
          const aId = String(a._id);
          const bId = String(b._id);

          /*
           * ------------------------------------------------
           * 1. SAME-DUTY ROTATION
           * ------------------------------------------------
           *
           * This is the most important rule.
           *
           * If John has never done this duty this month,
           * John should beat someone who already did it.
           */
          if (template.settings?.balanceAssignments !== false) {
            const aDutyKey = `${candidate.dutyKey}:member:${aId}`;

            const bDutyKey = `${candidate.dutyKey}:member:${bId}`;

            const aLastDutyDate = lastDutyDateByMember.get(aDutyKey) || null;

            const bLastDutyDate = lastDutyDateByMember.get(bDutyKey) || null;

            /*
             * Neither member has done this duty.
             *
             * They remain tied and later rules decide.
             */
            if (!aLastDutyDate && !bLastDutyDate) {
              // Continue to next ranking rule.
            } else if (!aLastDutyDate) {

            /*
             * A has never done this duty.
             * A gets priority.
             */
              return -1;
            } else if (!bLastDutyDate) {

            /*
             * B has never done this duty.
             * B gets priority.
             */
              return 1;
            } else if (aLastDutyDate !== bLastDutyDate) {

            /*
             * Both have done this duty.
             *
             * The member who has gone longer without
             * doing it gets priority.
             *
             * Earlier date = higher priority.
             */
              return aLastDutyDate.localeCompare(bLastDutyDate);
            }
          }

          /*
           * ------------------------------------------------
           * 2. ROLE ROTATION
           * ------------------------------------------------
           */
          if (template.settings?.rotateRoles !== false) {
            const aRoleScore = getRoleRotationScore({
              memberId: aId,
              roleName: slot.roleName,
              previousRoleByMember,
            });

            const bRoleScore = getRoleRotationScore({
              memberId: bId,
              roleName: slot.roleName,
              previousRoleByMember,
            });

            /*
             * 0 = did not recently perform role
             * 1 = did recently perform role
             *
             * Lower is better.
             */
            if (aRoleScore !== bRoleScore) {
              return aRoleScore - bRoleScore;
            }
          }

          /*
           * ------------------------------------------------
           * 3. OVERALL MONTHLY BALANCE
           * ------------------------------------------------
           */
          if (template.settings?.balanceAssignments !== false) {
            const aCount = memberCounts.get(aId) || 0;

            const bCount = memberCounts.get(bId) || 0;

            const countDifference = aCount - bCount;

            if (countDifference !== 0) {
              return countDifference;
            }
          }

          /*
           * ------------------------------------------------
           * 4. LAST ASSIGNMENT DATE
           * ------------------------------------------------
           *
           * If assignment counts are equal, prefer
           * whoever has gone longer without ANY duty.
           */
          const aLastDate = lastAssignedDate.get(aId) || '';

          const bLastDate = lastAssignedDate.get(bId) || '';

          if (aLastDate !== bLastDate) {
            /*
             * Empty date means the member has never
             * been assigned this month.
             */
            if (!aLastDate) return -1;
            if (!bLastDate) return 1;

            return aLastDate.localeCompare(bLastDate);
          }

          /*
           * ------------------------------------------------
           * 5. RANDOM TIE-BREAKER
           * ------------------------------------------------
           *
           * Since the array was shuffled before sorting,
           * returning 0 preserves the random order when
           * everything else is equal.
           */
          return 0;
        });

        const selectedMember = rankedMembers[0];

        const selectedId = String(selectedMember._id);

        /*
         * Add assignment.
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
         * Increment the member's assignment count
         * for THIS month.
         */
        memberCounts.set(selectedId, (memberCounts.get(selectedId) || 0) + 1);

        /*
         * Track their latest assignment date.
         */
        lastAssignedDate.set(selectedId, occurrence.date);

        /*
         * Track their latest role.
         */
        if (slot.roleName) {
          previousRoleByMember.set(
            selectedId,
            slot.roleName.trim().toLowerCase(),
          );
        }

        /*
         * Track their latest assignment to THIS
         * SPECIFIC DUTY.
         *
         * This is the key to weekly rotation.
         */
        const dutyMemberKey = `${candidate.dutyKey}:member:${selectedId}`;

        lastDutyDateByMember.set(dutyMemberKey, occurrence.date);

        /*
         * Record the assignment so overlapping
         * duties can be detected.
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
