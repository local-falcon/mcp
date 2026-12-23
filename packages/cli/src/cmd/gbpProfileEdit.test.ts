import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../errors.js";
import { gbpHarness, ok, person, PLACE, profile } from "./testGbp.js";

const h = await gbpHarness(mock.module);
beforeEach(h.begin);
afterEach(h.end);
const { call, edits } = h;

/** Runs an update from a file as a person who says yes. */
function run(what: "profile" | "hours", data: unknown) {
  const path = join(h.home(), "input.json");
  writeFileSync(path, JSON.stringify(data));
  return call(["gbp", what, "update", "--place-id", PLACE, "--file", path], person("y").io);
}
const options = (...more: string[]) => call(["gbp", "profile", "update", "--place-id", PLACE, ...more], person("y").io);

describe("profile update", () => {
  test("sends only what differs, and carries over what Google would otherwise erase", async () => {
    const r = await options("--phone", "(814) 555-0199", "--website", "https://www.example.com/", "--description", "Coffee and cake.\nBy the lake.");
    expect(r.code).toBe(0);
    expect(edits().map((e) => e.fields)).toEqual([{
      place_id: PLACE,
      "updates[phoneNumbers][primaryPhone]": "(814) 555-0199", "updates[phoneNumbers][additionalPhones][0]": "(814) 555-0101",
      "updates[profile][description]": "Coffee and cake.\nBy the lake.",
    }]);
    expect(r.stderr).toContain("now: (814) 555-0100");
    expect(r.stderr).toContain("will be: (814) 555-0199");
    expect(r.stderr).toContain("now: Coffee by the lake.");
    expect(r.stderr).toContain("  | Coffee and cake.\n  | By the lake.\n");
    expect(r.stderr).not.toContain("Website");
  });

  test("nothing that differs is up to date", async () => {
    const r = await options("--phone", "(814) 555-0100");
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("lready up to date");
    expect(edits()).toEqual([]);
  });

  test("prints what was changed, not the whole profile", async () => {
    const r = await options("--phone", "(814) 555-0199");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: "accepted", business: { place_id: PLACE }, changes: [{ was: "(814) 555-0100", now: "(814) 555-0199" }] });
    expect(Object.keys(JSON.parse(r.stdout))).toEqual(["status", "business", "changes"]);
  });

  test("a field that is empty now", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), profile: [], websiteUri: undefined });
    const r = await options("--description", "Coffee.", "--website", "https://example.com");
    expect(r.stderr).toContain("now: (none)");
    expect(edits()[0].fields).toEqual({ place_id: PLACE, "updates[websiteUri]": "https://example.com", "updates[profile][description]": "Coffee." });
  });

  test("an address is shown and sent whole", async () => {
    const r = await run("profile", { storefrontAddress: { addressLines: ["120 Harbor St"], postalCode: "16507" } });
    expect(r.stderr).toContain("now: 118 Harbor St, Erie, PA, 16501, US");
    expect(r.stderr).toContain("will be: 120 Harbor St, Erie, PA, 16507, US");
    expect(edits()[0].fields).toMatchObject({ "updates[storefrontAddress][addressLines][0]": "120 Harbor St", "updates[storefrontAddress][locality]": "Erie", "updates[storefrontAddress][postalCode]": "16507" });
  });

  test("an area is added when the file has every area there is", async () => {
    const placeInfos = [{ placeName: "Erie, PA", placeId: "ChIJerie" }, { placeName: "Girard, PA", placeId: "ChIJgirard" }];
    const r = await run("profile", { serviceArea: { places: { placeInfos } } });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("Girard, PA");
    expect(edits()[0].fields).toMatchObject({ "updates[serviceArea][businessType]": "CUSTOMER_AND_BUSINESS_LOCATION", "updates[serviceArea][places][placeInfos][1][placeId]": "ChIJgirard" });
  });

  test("hiding the address by changing the service area type is refused", async () => {
    const r = await run("profile", { serviceArea: { businessType: "CUSTOMER_LOCATION_ONLY" } });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("web app");
    expect(edits()).toEqual([]);
  });

  test("a business without a public address is not given one here, and can still change its areas", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), storefrontAddress: undefined, serviceArea: { ...profile().serviceArea, businessType: "CUSTOMER_LOCATION_ONLY" } });
    const r = await run("profile", { storefrontAddress: { addressLines: ["1 Main St"], locality: "Erie" } });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("web app");
    expect(edits()).toEqual([]);
    const placeInfos = [{ placeName: "Erie, PA", placeId: "ChIJerie" }, { placeName: "Girard, PA", placeId: "ChIJgirard" }];
    expect((await run("profile", { serviceArea: { businessType: "CUSTOMER_LOCATION_ONLY", places: { placeInfos } } })).code).toBe(0);
  });

  test("an address that differs only in its lines is a change, shown line by line", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), storefrontAddress: { ...profile().storefrontAddress, addressLines: ["118 Harbor St, Suite 2"] } });
    const r = await run("profile", { storefrontAddress: { addressLines: ["118 Harbor St", "Suite 2"] } });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("Address lines\n  now: 118 Harbor St, Suite 2\n  will be:\n  | 118 Harbor St\n  | Suite 2\n");
    expect(edits()[0].fields).toMatchObject({ "updates[storefrontAddress][addressLines][1]": "Suite 2" });
  });

  test("a part of an address that moves to another field is a change", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), storefrontAddress: { regionCode: "US", sublocality: "Erie", addressLines: ["1 A St"] } });
    const r = await run("profile", { storefrontAddress: { sublocality: "Erie, PA", regionCode: "US" } });
    expect(r.stderr).toContain("will be: 1 A St, Erie, PA, US");
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), storefrontAddress: { sublocality: "A", locality: "B, C", regionCode: "US" } });
    const moved = await run("profile", { storefrontAddress: { sublocality: "A, B", locality: "C" } });
    expect(moved.stderr).toContain("Address: sublocality\n  now: A\n  will be: A, B\n");
    expect(edits().length).toBe(2);
  });

  test("parts that move are named also when the address on one line changes", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), storefrontAddress: { sublocality: "Lakeside", locality: "Erie", postalCode: "16501", regionCode: "US" } });
    const r = await run("profile", { storefrontAddress: { sublocality: "Erie", locality: "Lakeside" } });
    expect(r.stderr).toContain("will be: Erie, Lakeside, 16501, US");
    expect(r.stderr).toContain("Address: sublocality\n  now: Lakeside\n  will be: Erie\n");
    expect(r.stderr).toContain("Address: locality\n  now: Erie\n  will be: Lakeside\n");
    expect(r.stderr).not.toContain("postalCode");
  });

  test("losing an address line is a removal", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), storefrontAddress: { ...profile().storefrontAddress, addressLines: ["118 Harbor St", "Suite 2"] } });
    const r = await run("profile", { storefrontAddress: { addressLines: ["118 Harbor St"] } });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("Would be removed:\n  Address: Suite 2\n");
    expect(edits()).toEqual([]);
  });

  test("the preview says that what was not given stays", async () => {
    expect((await options("--phone", "(814) 555-0199")).stderr).toContain("Phone numbers that are not listed here stay as they are.");
    const placeInfos = [{ placeName: "Erie, PA", placeId: "ChIJerie" }, { placeName: "Girard, PA", placeId: "ChIJgirard" }];
    expect((await run("profile", { serviceArea: { places: { placeInfos } } })).stderr).toContain("The rest of the service area stays as it is.");
    expect((await options("--description", "New")).stderr).not.toContain("stay");
  });

  test.each([
    ["a service area", { serviceArea: { places: { placeInfos: [{ placeName: "Girard, PA", placeId: "ChIJgirard" }] } } }, "Erie, PA"],
    ["another phone", { phoneNumbers: { additionalPhones: ["(814) 555-0102"] } }, "(814) 555-0101"],
  ])("refuses to remove %s, and says what would go", async (_name, data, gone) => {
    const r = await run("profile", data);
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toMatch(new RegExp(`Would be removed:\\n.*${gone.replace(/[()]/g, "\\$&")}`));
    expect(r.stderr).toContain("web app");
    expect(edits()).toEqual([]);
  });

  test("labels are added to the ones there are", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), labels: ["north"] });
    const r = await run("profile", { labels: ["lake"] });
    expect(r.stderr).toContain("  | north\n  | lake\n");
    expect(edits()[0].fields).toEqual({ place_id: PLACE, "updates[labels][0]": "lake" });
  });

  test.each([
    ["an unknown name", { colour: "red" }],
    ["clear", { title: "x", clear: "profile" }],
    ["replace", { title: "x", replace: "categories" }],
    ["status", { status: "CLOSED_PERMANENTLY" }],
    ["openInfo", { openInfo: { status: "CLOSED_PERMANENTLY" } }],
    ["an unknown inner name", { phoneNumbers: { fax: "1" } }],
    ["an empty text", { title: "" }],
    ["null", { profile: null }],
    ["an empty object", { profile: {} }],
    ["an empty list", { phoneNumbers: { additionalPhones: [] } }],
    ["text for an object", { phoneNumbers: "(814) 555-0199" }],
    ["a number for a text", { title: 5 }],
    ["nothing", {}],
  ])("a file with %s is refused before anything is read", async (_name, data) => {
    expect((await run("profile", data)).code).toBe(EXIT.usage);
    expect(h.requests).toEqual([]);
  });

  test.each([
    ["categories", { categories: { primaryCategory: { name: "categories/gcid:cafe" } } }, "web app"],
    ["services", { serviceItems: [{}] }, "web app"],
    ["hours", { regularHours: { periods: [] } }, "gbp hours update"],
  ])("%s are not changed here, and it says where", async (_name, data, where) => {
    const r = await run("profile", data);
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain(where);
    expect(h.requests).toEqual([]);
  });

  test.each([
    ["phones", { phoneNumbers: { primaryPhone: 5 } }],
    ["a list", { phoneNumbers: { additionalPhones: "x" } }],
    ["a description", { profile: "x" }],
  ])("%s that cannot be read send nothing", async (_name, state) => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), ...state });
    const r = await options("--phone", "(814) 555-0199", "--description", "New");
    expect(r.code).toBe(EXIT.apiFailure);
    expect(edits()).toEqual([]);
  });
});

const day = (open_day: string, open_time: string, close_time: string, close_day = open_day) => ({ open_day, open_time, close_day, close_time });

describe("hours update", () => {
  test("shows and sends only the days that change", async () => {
    const r = await run("hours", {
      regular: [day("MONDAY", "09:00", "12:00"), day("MONDAY", "13:00", "18:00"), day("TUESDAY", "00:00", "24:00"), day("FRIDAY", "18:00", "02:00", "SATURDAY")],
      special: [{ start_date: "2026-12-25", closed: true }, { start_date: "2026-12-31", open_time: "10:00", close_time: "14:00" }],
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("Monday\n  now: 09:00 to 12:00, 13:00 to 17:30\n  will be: 09:00 to 12:00, 13:00 to 18:00\n");
    expect(r.stderr).toContain("Friday\n  now: (none)\n  will be: 18:00 to 02:00 on Saturday\n");
    expect(r.stderr).toContain("2026-12-31\n  now: (none)\n  will be: 10:00 to 14:00\n");
    expect(r.stderr).not.toContain("Tuesday");
    expect(r.stderr).not.toContain("2026-12-25");
    expect(r.stderr).toContain("not listed here stay as they are");
    expect(edits().map((e) => e.fields)).toEqual([{
      place_id: PLACE,
      "regular[0][open_day]": "MONDAY", "regular[0][open_time]": "09:00", "regular[0][close_day]": "MONDAY", "regular[0][close_time]": "12:00",
      "regular[1][open_day]": "MONDAY", "regular[1][open_time]": "13:00", "regular[1][close_day]": "MONDAY", "regular[1][close_time]": "18:00",
      "regular[2][open_day]": "FRIDAY", "regular[2][open_time]": "18:00", "regular[2][close_day]": "SATURDAY", "regular[2][close_time]": "02:00",
      "special[0][start_date]": "2026-12-31", "special[0][open_time]": "10:00", "special[0][close_time]": "14:00",
    }]);
  });

  test("a closed range is shown and sent as one entry for each date", async () => {
    const r = await run("hours", { special: [{ start_date: "2026-12-30", end_date: "2027-01-01", closed: true }] });
    for (const date of ["2026-12-30", "2026-12-31", "2027-01-01"]) expect(r.stderr).toContain(`${date}\n  now: (none)\n  will be: closed\n`);
    expect(edits().map((e) => e.fields)).toEqual([{
      place_id: PLACE,
      "special[0][start_date]": "2026-12-30", "special[0][closed]": "true", "special[1][start_date]": "2026-12-31", "special[1][closed]": "true",
      "special[2][start_date]": "2027-01-01", "special[2][closed]": "true",
    }]);
  });

  test("a closed range has at most 31 days", async () => {
    expect((await run("hours", { special: [{ start_date: "2027-01-01", end_date: "2027-01-31", closed: true }] })).code).toBe(0);
    expect(edits().length).toBe(1);
    const r = await run("hours", { special: [{ start_date: "2027-01-01", end_date: "2027-02-01", closed: true }] });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("31 days");
    expect(edits().length).toBe(1);
  });

  test("hours of a date can go past midnight", async () => {
    await run("hours", { special: [{ start_date: "2026-12-31", end_date: "2027-01-01", open_time: "18:00", close_time: "11:59" }] });
    expect(edits()[0].fields).toMatchObject({ "special[0][start_date]": "2026-12-31", "special[0][end_date]": "2027-01-01", "special[0][close_time]": "11:59" });
  });

  const closedRange = { startDate: { year: 2026, month: 12, day: 24 }, endDate: { year: 2026, month: 12, day: 26 }, closed: true };
  const overnight = { startDate: { year: 2026, month: 12, day: 24 }, endDate: { year: 2026, month: 12, day: 25 }, openTime: { hours: 18 }, closeTime: { hours: 2 } };
  test.each([
    ["a closed range", closedRange, "2026-12-24 to 2026-12-26 closed"],
    ["hours past midnight", overnight, "2026-12-24 to 2026-12-25 18:00 to 02:00"],
  ])("%s that covers the date on Google is named, not shown as none", async (_name, entry, words) => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), specialHours: { specialHourPeriods: [entry] } });
    const r = await run("hours", { special: [{ start_date: "2026-12-25", open_time: "10:00", close_time: "14:00" }] });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain(words);
    expect(r.stderr).not.toContain("(none)");
    expect(r.stderr).toContain("in Google or the Local Falcon web app");
    expect(edits()).toEqual([]);
  });

  const special = (start: number, end: number, more: object) => ({ startDate: { year: 2026, month: 12, day: start }, endDate: { year: 2026, month: 12, day: end }, ...more });
  const times = (open: number, close: number) => ({ openTime: { hours: open }, closeTime: { hours: close } });
  const wanted = { start_date: "2026-12-25", open_time: "10:00", close_time: "14:00" };
  test.each([
    ["a closed range", [closedRange]],
    ["times over several days", [special(24, 26, times(9, 10))]],
    ["a close at noon the next day", [special(24, 25, times(18, 12))]],
    ["hours that overlap the new ones", [special(24, 25, times(18, 11))]],
    ["one that fits and one that does not", [overnight, special(25, 27, { closed: true })]],
  ])("the file is not offered as a way around %s", async (_name, entries) => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), specialHours: { specialHourPeriods: entries } });
    const r = await run("hours", { special: [wanted] });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("in Google or the Local Falcon web app");
    expect(r.stderr).not.toContain("in the file");
    expect(edits()).toEqual([]);
  });

  test("where the file is offered as a way around an entry, it is accepted", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), specialHours: { specialHourPeriods: [overnight] } });
    const r = await run("hours", { special: [wanted] });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("in the file too");
    expect(edits()).toEqual([]);
    const followed = await run("hours", { special: [wanted, { start_date: "2026-12-24", end_date: "2026-12-25", open_time: "18:00", close_time: "02:00" }] });
    expect(followed.code).toBe(0);
    expect(edits().map((e) => e.fields)).toEqual([{ place_id: PLACE, "special[0][start_date]": "2026-12-25", "special[0][open_time]": "10:00", "special[0][close_time]": "14:00" }]);
  });

  test("an entry on Google that is also in the file does not stand in the way", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), specialHours: { specialHourPeriods: [overnight] } });
    const r = await run("hours", { special: [
      { start_date: "2026-12-24", end_date: "2026-12-25", open_time: "18:00", close_time: "02:00" }, { start_date: "2026-12-25", open_time: "10:00", close_time: "14:00" },
    ] });
    expect(r.code).toBe(0);
    expect(edits().length).toBe(1);
  });

  const period = (openDay: string, open: number, closeDay: string, close: number) => ({ openDay, openTime: { hours: open }, closeDay, closeTime: { hours: close } });
  const withPeriods = (...periods: object[]) => { h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), regularHours: { periods } }); };
  test.each([
    ["all week", period("MONDAY", 0, "SUNDAY", 24), "Monday 00:00 to 24:00 on Sunday"],
    ["two days on", period("MONDAY", 9, "WEDNESDAY", 9), "Monday 09:00 to 09:00 on Wednesday"],
    ["round to the same time", period("SUNDAY", 0, "SUNDAY", 0), "Sunday 00:00 to 00:00"],
  ])("hours on Google that run %s are not changed here", async (_name, entry, words) => {
    withPeriods(entry);
    const r = await run("hours", { regular: [day("FRIDAY", "09:00", "17:00")] });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain(words);
    expect(r.stderr).toContain("web app");
    expect(edits()).toEqual([]);
    // They have no part in the hours of single dates.
    expect((await run("hours", { special: [{ start_date: "2027-03-02", closed: true }] })).code).toBe(0);
  });

  test("new hours that run into those of a day that is not in the file are refused", async () => {
    withPeriods(period("MONDAY", 1, "MONDAY", 5), period("SATURDAY", 18, "SUNDAY", 2));
    const night = await run("hours", { regular: [day("SUNDAY", "18:00", "02:00", "MONDAY")] });
    expect(night.code).toBe(EXIT.usage);
    expect(night.stderr).toContain("Monday 01:00 to 05:00");
    expect(night.stderr).toContain("in the file");
    const early = await run("hours", { regular: [day("SUNDAY", "01:00", "05:00")] });
    expect(early.code).toBe(EXIT.usage);
    expect(early.stderr).toContain("Saturday 18:00 to 02:00 on Sunday");
    expect(edits()).toEqual([]);
    expect((await run("hours", { regular: [day("SUNDAY", "18:00", "02:00", "MONDAY"), day("MONDAY", "02:00", "05:00")] })).code).toBe(0);
  });

  test.each([
    ["a repeated period", { regular: [day("MONDAY", "09:00", "12:00"), day("MONDAY", "09:00", "12:00")] }],
    ["overlapping periods", { regular: [day("FRIDAY", "09:00", "12:00"), day("FRIDAY", "11:00", "13:00")] }],
    ["a night that runs into the next day's hours", { regular: [day("SUNDAY", "18:00", "02:00", "MONDAY"), day("MONDAY", "01:00", "05:00")] }],
    ["a repeated date", { special: [{ start_date: "2027-03-02", closed: true }, { start_date: "2027-03-02", closed: true }] }],
    ["a date in a closed range", { special: [{ start_date: "2027-03-01", end_date: "2027-03-03", closed: true }, { start_date: "2027-03-02", open_time: "09:00", close_time: "10:00" }] }],
    ["overlapping hours of a date", { special: [{ start_date: "2027-03-02", open_time: "09:00", close_time: "12:00" }, { start_date: "2027-03-02", open_time: "11:00", close_time: "13:00" }] }],
  ])("a file with %s is refused before anything is read", async (_name, data) => {
    const r = await run("hours", data);
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("overlap");
    expect(h.requests).toEqual([]);
  });

  test("periods that only touch do not overlap", async () => {
    expect((await run("hours", { regular: [day("FRIDAY", "09:00", "12:00"), day("FRIDAY", "12:00", "15:00"), day("SUNDAY", "18:00", "02:00", "MONDAY"), day("SATURDAY", "02:00", "05:00")] })).code).toBe(0);
  });

  test.each([
    ["swapped for one at another time", [day("MONDAY", "09:00", "12:00"), day("MONDAY", "18:00", "20:00")]],
    ["only partly covered by one long period", [day("MONDAY", "09:00", "14:00")]],
  ])("a period that is %s is a removal", async (_name, regular) => {
    const r = await run("hours", { regular });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("Would be removed:\n  Monday 13:00 to 17:30\n");
    expect(edits()).toEqual([]);
  });

  test("one period that covers all there are removes nothing", async () => {
    expect((await run("hours", { regular: [day("MONDAY", "09:00", "18:00")] })).code).toBe(0);
    expect(edits().length).toBe(1);
  });

  test("refuses to lose an opening period of a day", async () => {
    const r = await run("hours", { regular: [day("MONDAY", "09:00", "12:00")] });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("Would be removed:\n  Monday 13:00 to 17:30\n");
    expect(edits()).toEqual([]);
  });

  test("the hours there are, in any order, are up to date", async () => {
    const r = await run("hours", { regular: [day("MONDAY", "13:00", "17:30"), day("MONDAY", "9:00", "12:00")] });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("lready up to date");
    expect(edits()).toEqual([]);
  });

  test("a special day changes from closed to open", async () => {
    await run("hours", { special: [{ start_date: "2026-12-25", open_time: "10:00", close_time: "12:00" }] });
    expect(edits()[0].fields).toEqual({ place_id: PLACE, "special[0][start_date]": "2026-12-25", "special[0][open_time]": "10:00", "special[0][close_time]": "12:00" });
  });

  test("midnight sent as an empty value is midnight", async () => {
    const midnight = { regularHours: { periods: [{ openDay: "TUESDAY", openTime: [], closeDay: "TUESDAY", closeTime: { hours: 24 } }] } };
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), ...midnight });
    expect((await run("hours", { regular: [day("TUESDAY", "00:00", "24:00")] })).stderr).toContain("lready up to date");
  });

  test.each([
    ["nothing", {}],
    ["an unknown name", { regular: [day("MONDAY", "09:00", "12:00")], replace: "regular" }],
    ["clear", { clear: "special" }],
    ["an empty list", { regular: [] }],
    ["null", { special: null }],
    ["an unknown day", { regular: [day("Funday", "09:00", "12:00")] }],
    ["a time that does not exist", { regular: [day("MONDAY", "09:00", "24:30")] }],
    ["a 12-hour time", { regular: [day("MONDAY", "9 AM", "5 PM")] }],
    ["a close before the open", { regular: [day("MONDAY", "18:00", "02:00")] }],
    ["a missing time", { regular: [{ open_day: "MONDAY", open_time: "09:00", close_day: "MONDAY" }] }],
    ["an unknown inner name", { regular: [{ ...day("MONDAY", "09:00", "12:00"), note: "x" }] }],
    ["no day", { special: [{ closed: true }] }],
    ["a day that does not exist", { special: [{ start_date: "2026-02-30", closed: true }] }],
    ["an end before the start", { special: [{ start_date: "2026-03-02", end_date: "2026-03-01", closed: true }] }],
    ["open hours over several days", { special: [{ start_date: "2026-03-02", end_date: "2026-03-04", open_time: "09:00", close_time: "10:00" }] }],
    ["a close after noon the next day", { special: [{ start_date: "2026-03-02", end_date: "2026-03-03", open_time: "09:00", close_time: "12:00" }] }],
    ["closed as text", { special: [{ start_date: "2026-03-02", closed: "no" }] }],
    ["closed with times", { special: [{ start_date: "2026-03-02", closed: true, open_time: "09:00", close_time: "10:00" }] }],
    ["neither closed nor times", { special: [{ start_date: "2026-03-02" }] }],
  ])("a file with %s is refused before anything is read", async (_name, data) => {
    expect((await run("hours", data)).code).toBe(EXIT.usage);
    expect(h.requests).toEqual([]);
  });

  test.each([{ regularHours: { periods: "x" } }, { regularHours: { periods: [{ openDay: "MONDAY" }] } }, { regularHours: "x" }])("hours that cannot be read send nothing: %p", async (state) => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), ...state });
    const r = await run("hours", { regular: [day("MONDAY", "09:00", "12:00")] });
    expect(r.code).toBe(EXIT.apiFailure);
    expect(edits()).toEqual([]);
  });
});
