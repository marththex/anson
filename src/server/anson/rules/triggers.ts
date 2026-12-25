import { localDate, workingDatesIn } from '../../domain/working-time.js';
import type { RuleBoard, RuleSprint } from './types.js';

export interface SprintDayFacts {
  /** Today in the board's zone, `YYYY-MM-DD`. */
  today: string;
  /** Working days of the sprint (start to end date). */
  totalWorkingDays: number;
  /** 1-based working-day number of today, or null when today is not a working day of the sprint. */
  workingDayNumber: number | null;
  isMidpoint: boolean;
  isLastWorkingDay: boolean;
}

/**
 * The scheduled-trigger facts for a sprint (design 11 schedules, REQ-JOB-04): the midpoint is
 * working day `ceil(N/2)` of the sprint's N working days (day 3 of 5, day 5 of 9 and of 10), the
 * last day is the sprint's end date or the last working day on or before it. Weekends are skipped
 * (the board's working days); there is no holiday calendar in v1. Today is read in the board's
 * zone. A sprint with no working day falls back to its end date. A sprint that runs past its end date has
 * no trigger day (a P4 decision). Any state other than `active` is never a trigger day.
 */
export function sprintDayFacts(now: Date, board: RuleBoard, sprint: RuleSprint): SprintDayFacts {
  const today = localDate(now, board.timeZone);
  const days = workingDatesIn(sprint.startDate, sprint.endDate, board.workingDays);
  const index = days.indexOf(today);
  const active = sprint.state === 'active';
  const lastWorking = days[days.length - 1];
  return {
    today,
    totalWorkingDays: days.length,
    workingDayNumber: index === -1 ? null : index + 1,
    isMidpoint: active && index !== -1 && index + 1 === Math.ceil(days.length / 2),
    isLastWorkingDay:
      active && (lastWorking === undefined ? today === sprint.endDate : today === lastWorking),
  };
}

/** Whether today is the sprint's midpoint working day (the mid-sprint risk check runs). */
export function isMidpointWorkingDay(now: Date, board: RuleBoard, sprint: RuleSprint): boolean {
  return sprintDayFacts(now, board, sprint).isMidpoint;
}

/** Whether today is the sprint's last working day (the sprint-end job runs). */
export function isLastWorkingDay(now: Date, board: RuleBoard, sprint: RuleSprint): boolean {
  return sprintDayFacts(now, board, sprint).isLastWorkingDay;
}
