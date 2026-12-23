import type { Ctx, Option } from "../commands.js";
import type { Change } from "../confirm.js";
import { choiceValue, dateValue, ELSEWHERE, listValue, objectValue, readFields, timeValue } from "./gbpInput.js";
import { listIn, objectIn, unreadable, type Planned } from "./gbpState.js";
import { usage } from "./shared.js";

const DAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];

export const hoursOptions: Record<string, Option> = {
  file: {
    type: "string",
    required: true,
    help:
      'JSON file with the new hours. "regular" is a list of {"open_day", "open_time", "close_day", "close_time"}, with every opening period of each day in it. ' +
      '"special" is a list of single dates: {"start_date", "closed": true}, or {"start_date", "open_time", "close_time"}. ' +
      '"end_date" closes every date up to it, 31 at most, or with times is the next day, for hours that go past midnight. ' +
      "Times are HH:MM, dates YYYY-MM-DD, days MONDAY to SUNDAY. Days that are not in it stay as they are",
  },
};

type Regular = { open_day: string; open_time: string; close_day: string; close_time: string };
type Special = { start_date: string; end_date?: string; closed?: true; open_time?: string; close_time?: string };
export type HoursInput = { regular?: Regular[]; special?: Special[] };

const CLOSED_MOST = 31;
const DAY = 24 * 60;
const WEEK = 7 * DAY;

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
const dateAfter = (date: string, days: number) => new Date((dayNumber(date) + days) * 86_400_000).toISOString().slice(0, 10);
const lastDate = (p: Special) => p.end_date ?? p.start_date;

/** From when to when, in minutes. */
type Span = [from: number, to: number];
const overlap = (a: Span, b: Span) => a[0] < b[1] && b[0] < a[1];

/** The time a period takes, from the start of the day it opens on. */
function regularSpan(p: Regular): Span {
  const days = (DAYS.indexOf(p.close_day) - DAYS.indexOf(p.open_day) + 7) % 7;
  return [minutes(p.open_time), days * DAY + minutes(p.close_time)];
}
function specialSpan(p: Special): Span {
  const days = dayNumber(lastDate(p)) - dayNumber(p.start_date);
  return p.closed ? [0, (days + 1) * DAY] : [minutes(p.open_time!), days * DAY + minutes(p.close_time!)];
}

function readRegular(entry: unknown, label: string): Regular {
  const given = objectValue(entry, label, ["open_day", "open_time", "close_day", "close_time"]);
  const period = {
    open_day: choiceValue(given.open_day, `${label}: open_day`, DAYS),
    open_time: timeValue(given.open_time, `${label}: open_time`),
    close_day: choiceValue(given.close_day, `${label}: close_day`, DAYS),
    close_time: timeValue(given.close_time, `${label}: close_time`),
  };
  if (period.open_day === period.close_day && period.close_time <= period.open_time) {
    throw usage(`${label} closes before it opens. For hours past midnight, close_day is the next day.`);
  }
  return period;
}

/** Whether hours belong to one date: they end on it, or before noon on the next. */
const isOneNight = (days: number, close: string) => !days || (days === 1 && close < "12:00");

/** One date's hours, or an entry for each date of a closure: Google closes only the first date of a longer one. */
function readSpecial(entry: unknown, label: string): Special[] {
  const given = objectValue(entry, label, ["start_date", "end_date", "closed", "open_time", "close_time"]);
  const start_date = dateValue(given.start_date, `${label}: start_date`);
  const end_date = given.end_date === undefined ? start_date : dateValue(given.end_date, `${label}: end_date`);
  if (end_date < start_date) throw usage(`${label} ends before it starts.`);
  const days = dayNumber(end_date) - dayNumber(start_date);
  if (given.closed !== undefined && typeof given.closed !== "boolean") throw usage(`${label}: closed must be true or false.`);
  if (given.closed) {
    if (given.open_time !== undefined || given.close_time !== undefined) throw usage(`${label} is closed, so it cannot have times.`);
    if (days >= CLOSED_MOST) throw usage(`${label} closes more than ${CLOSED_MOST} days. Close the business for longer in Google or the Local Falcon web app.`);
    return Array.from({ length: days + 1 }, (_, i) => ({ start_date: dateAfter(start_date, i), closed: true }));
  }
  const open_time = timeValue(given.open_time, `${label}: open_time (or "closed": true)`);
  const close_time = timeValue(given.close_time, `${label}: close_time`);
  if (!days && close_time <= open_time) throw usage(`${label} closes before it opens. For hours past midnight, end_date is the next day.`);
  if (!isOneNight(days, close_time)) {
    throw usage(`${label} is for one date. With times, end_date can only be the next day, for hours past midnight that end before noon. Add an entry for each date.`);
  }
  return [{ start_date, ...(days && { end_date }), open_time, close_time }];
}

/** Refuses entries that take the same time twice: Google would refuse them, or keep only some. */
function refuseOverlap<T>(entries: T[], name: string, clash: (a: T, b: T) => boolean, nameOf: (entry: T) => string): T[] {
  entries.forEach((a, i) => {
    const b = entries.slice(i + 1).find((other) => clash(a, other));
    if (b) throw usage(`"${name}" has entries that overlap: ${nameOf(a)}, and ${nameOf(b)}.`);
  });
  return entries;
}

function regularClash(a: Regular, b: Regular): boolean {
  const apart = (DAYS.indexOf(b.open_day) - DAYS.indexOf(a.open_day)) * DAY;
  const [first, second] = [regularSpan(a), regularSpan(b)];
  // Sunday runs into Monday.
  return [-WEEK, 0, WEEK].some((week) => overlap(first, [second[0] + apart + week, second[1] + apart + week]));
}

/** A closed date is one on which nothing opens. The night before can still run into it. */
function specialClash(a: Special, b: Special): boolean {
  if (a.closed || b.closed) return a.start_date === b.start_date;
  const apart = (dayNumber(b.start_date) - dayNumber(a.start_date)) * DAY;
  const [first, second] = [specialSpan(a), specialSpan(b)];
  return overlap(first, [second[0] + apart, second[1] + apart]);
}

/** Reads and checks the hours in --file. */
export async function readHours(ctx: Ctx): Promise<HoursInput> {
  const given = await readFields(ctx, ["regular", "special"], {}, () => ({}));
  return {
    ...(given.regular !== undefined && { regular: refuseOverlap(listValue(given.regular, '"regular"', readRegular), "regular", regularClash, regularName) }),
    ...(given.special !== undefined && { special: refuseOverlap(listValue(given.special, '"special"', readSpecial).flat(), "special", specialClash, specialName) }),
  };
}

const what = "opening hours";

function number(value: unknown, most: number): string {
  const n = value === undefined || value === null ? 0 : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > most) throw unreadable(what);
  return String(n).padStart(2, "0");
}

/** Google leaves out what is zero, so midnight can be an empty value. A time that is missing altogether is not midnight. */
function timeNow(value: unknown): string {
  if (value === undefined || value === null) throw unreadable(what);
  const time = objectIn(value, what);
  return `${number(time.hours, 24)}:${number(time.minutes, 59)}`;
}

function dateNow(value: unknown): string {
  const { year, month, day } = objectIn(value, what);
  if (!year || !month || !day) throw unreadable(what);
  return `${number(year, 9999)}-${number(month, 12)}-${number(day, 31)}`;
}

function regularNow(location: Record<string, unknown>): Regular[] {
  return listIn(objectIn(location.regularHours, what).periods, what).map((entry) => {
    const period = objectIn(entry, what);
    const [open_day, close_day] = [String(period.openDay), String(period.closeDay)];
    if (!DAYS.includes(open_day) || !DAYS.includes(close_day)) throw unreadable(what);
    return { open_day, open_time: timeNow(period.openTime), close_day, close_time: timeNow(period.closeTime) };
  });
}

function specialNow(location: Record<string, unknown>): Special[] {
  return listIn(objectIn(location.specialHours, what).specialHourPeriods, what).map((entry) => {
    const period = objectIn(entry, what);
    const start_date = dateNow(period.startDate);
    const end_date = period.endDate === undefined || period.endDate === null ? start_date : dateNow(period.endDate);
    const dates = { start_date, ...(end_date !== start_date && { end_date }) };
    return period.closed === true ? { ...dates, closed: true } : { ...dates, open_time: timeNow(period.openTime), close_time: timeNow(period.closeTime) };
  });
}

const dayName = (day: string) => day[0] + day.slice(1).toLowerCase();
const regularText = (p: Regular) => `${p.open_time} to ${p.close_time}${p.close_day === p.open_day ? "" : ` on ${dayName(p.close_day)}`}`;
const specialText = (p: Special) => (p.closed ? "closed" : `${p.open_time} to ${p.close_time}`);
const specialKey = (p: Special) => (p.end_date ? `${p.start_date} to ${p.end_date}` : p.start_date);
const regularName = (p: Regular) => `${dayName(p.open_day)} ${regularText(p)}`;
const specialName = (p: Special) => `${specialKey(p)} ${specialText(p)}`;

/** The periods there are now that nothing takes the place of: no new one covers them, and none of the others overlaps them. */
function lost<T>(before: T[], after: T[], spanOf: (period: T) => Span): T[] {
  const spans = after.map(spanOf);
  const free = new Set(spans);
  const left = before.filter((period) => {
    const [from, to] = spanOf(period);
    const cover = spans.find((span) => span[0] <= from && to <= span[1]);
    if (cover) free.delete(cover);
    return !cover;
  });
  return left.filter((period) => {
    const instead = [...free].find((span) => overlap(span, spanOf(period)));
    if (instead) free.delete(instead);
    return !instead;
  });
}

/** Refuses dates that an entry on Google covers under another start or end: the new hours would not take its place. */
function refuseCovered(given: Special[], now: Special[]): void {
  const replaced = new Set(given.map(specialKey));
  const covering = now.filter((n) => !replaced.has(specialKey(n)) && given.some((g) => g.start_date <= lastDate(n) && n.start_date <= lastDate(g)));
  if (!covering.length) return;
  // Entries that a file can hold as they are, next to the new ones, can stay that way.
  const fits = (n: Special) =>
    (n.closed ? !n.end_date : isOneNight(dayNumber(lastDate(n)) - dayNumber(n.start_date), n.close_time!) && specialSpan(n)[0] < specialSpan(n)[1]) &&
    !given.some((g) => specialClash(g, n));
  const place = "in Google or the Local Falcon web app";
  throw usage(
    `Google already has special hours that cover some of these dates with another start or end: ${covering.map(specialName).join("; ")}. ` +
      "They would stay next to the new ones. Nothing was sent. " +
      (covering.every(fits) ? `Give them in the file too, with the same dates and times, or change them ${place} first.` : `Change them ${place} first.`),
  );
}

/** Refuses regular hours that cannot be compared a day at a time, and new ones that run into a day that is kept. */
function refuseRegular(given: Regular[], now: Regular[]): void {
  if (!given.length) return;
  const long = now.filter((p) => regularSpan(p)[1] > 2 * DAY || regularSpan(p)[1] <= regularSpan(p)[0]);
  if (long.length) {
    throw usage(`The hours on Google run over several days: ${long.map(regularName).join("; ")}. Hours like that cannot be changed here. Nothing was sent. ${ELSEWHERE}`);
  }
  const days = new Set(given.map((p) => p.open_day));
  const hit = now.filter((n) => !days.has(n.open_day) && given.some((g) => regularClash(g, n)));
  if (hit.length) {
    throw usage(
      `The new hours overlap hours on Google of a day that is not in the file: ${hit.map(regularName).join("; ")}. Nothing was sent. ` +
        "Give the hours of that day in the file too, so that they do not overlap.",
    );
  }
}

/**
 * Compares the periods that were given with the ones there are, a day at a time: the periods sent for
 * a day take the place of all that day has, and other days are kept.
 */
function compare<T>(given: T[], now: T[], keyOf: (period: T) => string, textOf: (period: T) => string, spanOf: (period: T) => Span) {
  const [changes, removed, send]: [Change[], string[], T[]] = [[], [], []];
  for (const key of [...new Set(given.map(keyOf))]) {
    const sorted = (periods: T[]) => periods.filter((p) => keyOf(p) === key).sort((a, b) => (textOf(a) < textOf(b) ? -1 : 1));
    const [before, after] = [sorted(now), sorted(given)];
    const [was, will] = [before.map(textOf), after.map(textOf)];
    if (was.join() === will.join()) continue;
    changes.push({ field: key, now: was.join(", ") || null, next: will.join(", ") });
    removed.push(...lost(before, after, spanOf).map((period) => `${key} ${textOf(period)}`));
    send.push(...after);
  }
  return { changes, removed, send };
}

/** What changes in the hours, and which opening periods a day would lose. */
export function planHours(given: HoursInput, location: Record<string, unknown>): Planned {
  const order = (a: Regular, b: Regular) => DAYS.indexOf(a.open_day) - DAYS.indexOf(b.open_day);
  const [days, daysNow] = [[...(given.regular ?? [])].sort(order), regularNow(location)];
  refuseRegular(days, daysNow);
  const regular = compare(days, daysNow, (p) => dayName(p.open_day), regularText, regularSpan);
  const [dates, datesNow] = [given.special ?? [], specialNow(location)];
  refuseCovered(dates, datesNow);
  const special = compare(dates, datesNow, specialKey, specialText, specialSpan);
  return {
    changes: [...regular.changes, ...special.changes],
    removed: [...regular.removed, ...special.removed],
    notes: ["Days that are not listed here stay as they are."],
    send: { ...(regular.send.length && { regular: regular.send }), ...(special.send.length && { special: special.send }) },
  };
}
