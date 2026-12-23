import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, EXIT } from "../errors.js";
import { dropped, gbpHarness, ok, person, PLACE, POST, post, profile, refused, REVIEW, review } from "./testGbp.js";

const h = await gbpHarness(mock.module);
beforeEach(h.begin);
afterEach(h.end);

const { gbpEditCommands } = await import("./gbpEdit.js");
const { call, edits } = h;
const at = ["--place-id", PLACE];
const reply = (text = "Thank you, Sam.", ...more: string[]) => ["gbp", "reply", REVIEW, ...at, "--text", text, ...more];
const create = (...more: string[]) => ["gbp", "post", "create", ...at, "--summary", "Live music on Friday.", ...more];
const update = (...more: string[]) => ["gbp", "post", "update", POST, ...at, ...more];
const phone = (...more: string[]) => ["gbp", "profile", "update", ...at, "--phone", "(814) 555-0199", ...more];

function file(data: unknown): string {
  const path = join(h.home(), "input.json");
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
  return path;
}
/** The code from a run without a terminal, which must not have sent anything. */
async function codeFor(argv: string[]): Promise<string> {
  const before = edits().length;
  const r = await call(argv);
  expect(r.code).toBe(EXIT.notRun);
  expect(edits().length).toBe(before);
  return JSON.parse(r.stdout).confirm;
}

const ALL: [string, string[], string][] = [
  ["reply", reply(), "/v2/gbp/reply-review/"],
  ["post create", create(), "/v2/gbp/create-post/"],
  ["post update", update("--summary", "Open late on Saturday."), "/v2/gbp/update-post/"],
  ["profile update", phone(), "/v2/gbp/update-location/"],
];

describe("without a terminal", () => {
  test.each(ALL)("%s: shows the change and a code, and only the second run sends it, once", async (_name, argv, path) => {
    const first = await call(argv);
    expect(first.code).toBe(EXIT.notRun);
    expect(edits()).toEqual([]);
    const shown = JSON.parse(first.stdout);
    expect(Object.keys(shown)).toEqual(["status", "business", "action", "changes", "confirm", "expires"]);
    expect(shown.status).toBe("needs_confirmation");
    expect(shown.business).toEqual({ place_id: PLACE, name: "Example Cafe", address: "118 Harbor St, Erie, PA, 16501, US" });
    expect(shown.confirm).toMatch(/^\d+\.[0-9a-f]{16}$/);
    expect(shown.expires).toBe(new Date(h.clock.now + 600_000).toISOString());
    expect(first.stderr).toContain("Example Cafe");
    expect(first.stderr).toContain("118 Harbor St");
    expect(first.stderr).toContain("wait for their answer");
    expect(first.stderr).toContain("--confirm");

    const second = await call([...argv, "--confirm", shown.confirm]);
    expect(second.code).toBe(0);
    expect(edits().map((r) => r.path)).toEqual([path]);
    expect(JSON.parse(second.stdout)).toBeObject();
    for (const field of ["clear", "replace", "confirm", "status"]) expect(edits()[0].fields).not.toHaveProperty(field);
  });

  test("a code works once, and is not renewed by a refusal", async () => {
    const code = await codeFor(reply());
    expect((await call(reply(undefined, "--confirm", code))).code).toBe(0);
    const again = await call(reply(undefined, "--confirm", code));
    expect(again.code).toBe(EXIT.notRun);
    expect(again.stderr).toContain("already been used");
    expect(again.stdout).toBe("");
    expect(edits().length).toBe(1);
  });

  test("two runs at once with one code send one edit", async () => {
    const code = await codeFor(create());
    const both = await Promise.all([call(create("--confirm", code)), call(create("--confirm", code))]);
    expect(both.map((r) => r.code).sort()).toEqual([0, EXIT.notRun]);
    expect(edits().length).toBe(1);
  });

  test.each([
    ["text", () => reply("Thank you."), {}],
    ["business", () => reply().map((a) => (a === PLACE ? `${PLACE}7` : a)), {}],
    ["account", () => reply(), { env: { LOCAL_FALCON_API_KEY: "another-key" } }],
    ["command", () => ["gbp", "post", "create", ...at, "--summary", "Thank you, Sam."], {}],
  ])("a code is refused for another %s", async (_name, argv, over) => {
    const code = await codeFor(reply());
    const r = await call([...argv(), "--confirm", code], over);
    expect(r.code).toBe(EXIT.notRun);
    expect(r.stderr).toContain("does not match");
    expect(r.stdout).toBe("");
    expect(edits()).toEqual([]);
  });

  test("a code is refused for another review or post", async () => {
    h.answers()["/v2/gbp/reviews/"] = ({ fields }) => ok({ locations: [{ reviews: [review({ review_id: fields.review_id })] }] });
    h.answers()["/v2/gbp/posts/"] = ({ fields }) => ok({ posts: [post({ post_id: fields.post_id })] });
    for (const [argv, id] of [[reply(), REVIEW], [update("--summary", "New"), POST]] as const) {
      const code = await codeFor([...argv]);
      const r = await call([...argv.map((a) => (a === id ? "99" : a)), "--confirm", code]);
      expect(r.code).toBe(EXIT.notRun);
      expect(r.stderr).toContain("does not match");
    }
    expect(edits()).toEqual([]);
  });

  test("a code is refused once what is on Google has changed", async () => {
    const code = await codeFor(reply());
    h.answers()["/v2/gbp/reviews/"] = () => ok({ locations: [{ reviews: [review({ reply: "Thanks from a colleague." })] }] });
    const r = await call(reply(undefined, "--confirm", code));
    expect(r.code).toBe(EXIT.notRun);
    expect(r.stderr).toContain("does not match");
    expect(edits()).toEqual([]);
  });

  test("a code lasts 10 minutes", async () => {
    const code = await codeFor(phone());
    h.clock.now += 599_000;
    expect((await call(phone("--confirm", code))).code).toBe(0);
    const late = await codeFor(phone());
    h.clock.now += 600_000;
    const r = await call(phone("--confirm", late));
    expect(r.code).toBe(EXIT.notRun);
    expect(r.stderr).toContain("expired");
    expect(edits().length).toBe(1);
  });

  test("a code that lasts longer than any that is given is refused", async () => {
    const code = await codeFor(phone());
    h.clock.now -= 1_000;
    const r = await call(phone("--confirm", code));
    expect(r.code).toBe(EXIT.notRun);
    expect(edits()).toEqual([]);
  });

  test("an expiry cannot be changed", async () => {
    const [expiry, mark] = (await codeFor(phone())).split(".");
    h.clock.now += 600_000;
    const r = await call(phone("--confirm", `${Number(expiry) + 600}.${mark}`));
    expect(r.code).toBe(EXIT.notRun);
    expect(edits()).toEqual([]);
  });

  test.each(["", "yes", "1.2", "../../x", "1800000600.zzzzzzzzzzzzzzzz"])("%p is not a code", async (code) => {
    const r = await call(phone(`--confirm=${code}`));
    expect(r.code).toBe(EXIT.notRun);
    expect(r.stdout).toBe("");
    expect(edits()).toEqual([]);
  });

  test("CI counts as no terminal", async () => {
    const r = await call(phone(), { ...person("y").io, env: { LOCAL_FALCON_API_KEY: "test-only-key", CI: "1" } });
    expect(r.code).toBe(EXIT.notRun);
    expect(JSON.parse(r.stdout).confirm).toBeString();
    expect(edits()).toEqual([]);
  });
});

describe("what is kept on this computer", () => {
  test("the folder is made for someone who only has the variable, and nothing kept holds the key", async () => {
    expect(existsSync(h.folder())).toBe(false);
    const code = await codeFor(phone());
    await call(phone("--confirm", code));
    const names = readdirSync(h.folder());
    expect(names.length).toBe(2);
    for (const name of names) {
      expect(readFileSync(join(h.folder(), name), "utf8")).not.toContain("test-only-key");
      if (process.platform !== "win32") expect(statSync(join(h.folder(), name)).mode & 0o777).toBe(0o600);
    }
  });

  test("the secret is never shown", async () => {
    const first = await call(phone());
    const secret = readFileSync(join(h.folder(), "confirm-secret"), "utf8").trim();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(first.stdout + first.stderr).not.toContain(secret);
  });

  test("two first runs at once agree on one secret", async () => {
    const [a, b] = await Promise.all([codeFor(phone()), codeFor(phone("--website", "https://new.example.com"))]);
    expect((await call(phone("--confirm", a))).code).toBe(0);
    expect((await call(phone("--website", "https://new.example.com", "--confirm", b))).code).toBe(0);
  });

  test.each([["missing", undefined], ["damaged", "xyz"], ["empty", ""]])("a %s secret only makes earlier codes invalid", async (_name, text) => {
    const code = await codeFor(phone());
    const path = join(h.folder(), "confirm-secret");
    // A new file each time: Bun can keep the one it made open, which on Windows stops anything from taking its place.
    rmSync(path);
    if (text !== undefined) writeFileSync(path, text);
    const r = await call(phone("--confirm", code));
    expect(r.code).toBe(EXIT.notRun);
    expect(edits()).toEqual([]);
    expect((await call(phone("--confirm", await codeFor(phone())))).code).toBe(0);
  });

  test("nothing is sent if the use of a code cannot be recorded", async () => {
    const code = await codeFor(phone());
    // Once the secret has been read, a file takes the place of the folder.
    let reads = 0;
    h.answers()["/v2/gbp/location/"] = () => {
      if (++reads === 2) {
        rmSync(h.folder(), { recursive: true });
        writeFileSync(h.folder(), "");
      }
      return ok(profile());
    };
    const r = await call(phone("--confirm", code));
    expect(r.code).toBe(EXIT.apiFailure);
    expect(r.stderr).toContain("Nothing was sent");
    expect(edits()).toEqual([]);
  });

  test("records of used codes are kept for a day after they expire", async () => {
    const used = () => readdirSync(h.folder()).filter((name) => name.startsWith("confirm-used-")).length;
    await call(phone("--confirm", await codeFor(phone())));
    h.clock.now += 86_000_000;
    await call(phone("--confirm", await codeFor(phone())));
    expect(used()).toBe(2);
    h.clock.now += 1_000_000;
    await call(phone("--confirm", await codeFor(phone())));
    expect(used()).toBe(2);
  });
});

describe("in a terminal", () => {
  test.each(ALL)("%s: y sends it once, after one question that earlier key presses cannot answer", async (_name, argv) => {
    const who = person("y");
    const r = await call(argv, who.io);
    expect(r.code).toBe(0);
    expect(edits().length).toBe(1);
    expect(who.asked).toEqual([{ question: "Continue? [y/N] ", fresh: true }]);
    expect(r.stderr).not.toContain("--confirm");
    expect(existsSync(h.folder())).toBe(false);
  });

  test.each(["", "n", "yep", "no"])("%p sends nothing", async (answer) => {
    const r = await call(reply(), person(answer).io);
    expect(r.code).toBe(EXIT.notRun);
    expect(edits()).toEqual([]);
  });

  test("closing the question sends nothing", async () => {
    const ask = async () => { throw new CliError("Cancelled.", EXIT.notRun); };
    const r = await call(reply(), { ...person().io, ask });
    expect(r.code).toBe(EXIT.notRun);
    expect(edits()).toEqual([]);
  });

  test("a code still works there, without a question", async () => {
    const who = person();
    const r = await call(reply(undefined, "--confirm", await codeFor(reply())), who.io);
    expect(r.code).toBe(0);
    expect(who.asked).toEqual([]);
    expect(edits().length).toBe(1);
  });

  test.each([
    ["the reply", "/v2/gbp/reviews/", () => ok({ locations: [{ reviews: [review({ reply: "Someone else's reply" })] }] })],
    ["the review", "/v2/gbp/reviews/", () => ok({ locations: [{ reviews: [review({ comment: "Terrible." })] }] })],
    ["the business", "/v2/gbp/location/", () => ok({ ...profile(), title: "Another Cafe" })],
  ])("stops if %s changed while the question was open", async (_name, path, answer) => {
    const before = h.answers()[path];
    h.answers()[path] = (request, index) => (index ? answer() : before(request, index));
    const r = await call(reply(), person("y").io);
    expect(r.code).toBe(EXIT.notRun);
    expect(r.stderr).toContain("changed");
    expect(edits()).toEqual([]);
  });

  test("stops if the change has become one that is refused", async () => {
    const events = [post({ topic_type: "EVENT", event: { title: "Jazz", schedule: { start_date: { year: 2026, month: 3, day: 6 }, end_date: { year: 2026, month: 3, day: 6 } } } }), post()];
    h.answers()["/v2/gbp/posts/"] = (_r, index) => ok({ posts: [events[index]] });
    const r = await call(update("--file", file({ event: { title: "Jazz night", start_date: "2026-03-06", end_date: "2026-03-06" } })), person("y").io);
    expect(r.code).toBe(EXIT.notRun);
    expect(r.stderr).toContain("changed");
    expect(edits()).toEqual([]);
  });

  test("stops if the state cannot be read again", async () => {
    h.answers()["/v2/gbp/reviews/"] = (_r, index) => (index ? refused(500, "Down") : ok({ locations: [{ reviews: [review()] }] }));
    const r = await call(reply(), person("y").io);
    expect(r.code).toBe(EXIT.apiFailure);
    expect(edits()).toEqual([]);
  });

  test("Ctrl-C before the edit is sent sends nothing", async () => {
    h.answers()["/v2/gbp/location/"] = (_r, index) => {
      if (index) process.emit("SIGINT");
      return ok(profile());
    };
    const r = await call(phone(), person("y").io);
    expect(r.code).toBe(EXIT.notRun);
    expect(edits()).toEqual([]);
  });
});

describe("before anything is read", () => {
  test.each([
    ["reply", reply(undefined, "--yes")],
    ["create", create("--yes")],
    ["update", update("--summary", "x", "--yes")],
    ["profile", phone("--yes")],
    ["hours", ["gbp", "hours", "update", ...at, "--file", "x.json", "--yes"]],
  ])("--yes does not approve: %s", async (_name, argv) => {
    const r = await call(argv);
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain("--yes");
    expect(r.stderr).toContain("--confirm");
    expect(h.requests).toEqual([]);
  });

  test.each([
    ["an empty reply", reply("  ")],
    ["a long reply", reply("a".repeat(4097))],
    ["characters that cannot be seen", reply("Thank you\u202e, Sam")],
    ["a zero-width character", reply("Thank\u200b you")],
    ["a long post", ["gbp", "post", "create", ...at, "--summary", "a".repeat(1501)]],
    ["an empty post", ["gbp", "post", "create", ...at, "--summary", ""]],
    ["a post without text", ["gbp", "post", "create", ...at]],
    ["a button without an address", create("--button", "BOOK")],
    ["an address without a button", create("--url", "https://example.com")],
    ["a call button with an address", create("--button", "CALL", "--url", "https://example.com")],
    ["an unknown button", create("--button", "DANCE", "--url", "https://example.com")],
    ["an http address", create("--button", "BOOK", "--url", "http://example.com")],
    ["an http photo", create("--photo", "http://example.com/a.jpg")],
    ["an event without a file", create("--topic", "EVENT")],
    ["a language that is not one", create("--language", "english please")],
    ["nothing to update", update()],
    ["two place IDs", ["gbp", "reply", REVIEW, "--place-id", `${PLACE},other`, "--text", "Hi"]],
    ["a review ID with a space", ["gbp", "reply", "a b", ...at, "--text", "Hi"]],
    ["no review ID", ["gbp", "reply", ...at, "--text", "Hi"]],
    ["a long description", ["gbp", "profile", "update", ...at, "--description", "a".repeat(751)]],
    ["an empty phone", ["gbp", "profile", "update", ...at, "--phone", ""]],
    ["words as a phone", ["gbp", "profile", "update", ...at, "--phone", "call me"]],
    ["an http website", ["gbp", "profile", "update", ...at, "--website", "http://example.com"]],
    ["no profile change", ["gbp", "profile", "update", ...at]],
  ])("refuses %s", async (_name, argv) => {
    const r = await call(argv);
    expect(r.code).toBe(EXIT.usage);
    expect(h.requests).toEqual([]);
  });

  test.each([
    ["a soft hyphen", "co\u00adffee"], ["a blank braille cell", "a\u2800b"], ["a Hangul filler", "a\u3164b"], ["a word joiner", "a\u2060b"], ["a hidden tag", "a\u{e0041}b"],
    ["a flag with a hidden message", "\u{1f3f4}\u{e0068}\u{e0069}\u{e007f}"], ["a joiner between Latin letters", "a\u200db"], ["a non-joiner at the end", "ok\u200c"], ["a joiner between Latin and Persian", "PDF\u200dها"], ["a non-joiner between Latin letters", "a\u200cb"],
    ["a joiner after a precomposed Latin letter", "\u00e4\u200d"], ["a joiner after a decomposed one", "a\u0308\u200d"], ["a non-joiner after a decomposed one", "a\u0308\u200cb"], ["two non-joiners", "می\u200c\u200cرود"], ["a joiner after punctuation", "،\u200d"],
    ["two joiners", "\u{1f469}\u200d\u200d\u{1f4bb}"], ["a variation selector after a letter", "a\ufe0fb"], ["a digit with one but no keycap", "1\ufe0f"], ["a supplementary selector", "a\u{e0101}"],
    ["a grapheme joiner", "a\u034fb"], ["a line separator", "a\u2028b"], ["a right-to-left mark", "a\u200fb"],
  ])("refuses %s", async (_name, text) => {
    const r = await call(reply(text));
    expect(r.code).toBe(EXIT.usage);
    expect(h.requests).toEqual([]);
  });

  test.each([
    ["a family", "👨‍👩‍👧"], ["a skin tone and a profession", "🧑🏽‍💻"], ["a heart on fire", "❤️‍🔥"], ["a runner", "🏃🏽‍♂️ 🏃‍♀️"], ["a rainbow flag", "🏳️‍🌈"],
    ["a country flag", "🇺🇸"], ["the flag of Scotland", "🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}"], ["keycaps", "1️⃣ #️⃣"], ["a text style", "☎︎"],
    ["Persian", "از شما ممنونیم، می‌خواهیم دوباره شما را ببینیم. خانه‌ها"], ["a Persian ending on a number", "۱۰\u200cها"], ["a Persian ending on a Latin word", "PDF\u200cها"], ["one on a decomposed Latin letter", "cafe\u0301\u200cها"], ["a Persian date", "۱۴۰۵ ه\u200d.ش"], ["Persian with a combining mark", "خانهٔ\u200cما"], ["a word-final non-joiner in Persian", "می\u200c رود"],
    ["a word-final non-joiner in Hindi", "श्रीमान्\u200c नमस्ते"], ["Malayalam", "അവന്\u200d വന്നു. നന്ദി, അവള്\u200d"], ["Hindi", "आपका धन्यवाद, क्‍षमा, श्रीमान्‌जी"], ["Japanese names", "葛\u{e0100}城"], ["Arabic and Hebrew", "شكرا תודה"],
  ])("accepts %s, and sends it as it is", async (_name, text) => {
    expect((await call(reply(text), person("y").io)).code).toBe(0);
    expect(edits()[0].fields.reply).toBe(text);
  });

  test("the longest texts allowed are taken, counted in characters", async () => {
    await codeFor(reply("é".repeat(4095) + "😀"));
    await codeFor(["gbp", "post", "create", ...at, "--summary", "😀".repeat(1500)]);
  });

  const event = { title: "Jazz night", start_date: "2026-03-06", end_date: "2026-03-06" };
  test.each([
    ["not JSON", "{"],
    ["an unknown name", { summary: "x", clear: "summary" }],
    ["replace", { summary: "x", replace: "media" }],
    ["confirm", { summary: "x", confirm: "DELETE_POST" }],
    ["status", { summary: "x", status: "CLOSED_PERMANENTLY" }],
    ["null", { summary: null }],
    ["an empty list", { summary: "x", media: [] }],
    ["an event without its details", { summary: "x", topicType: "EVENT" }],
    ["an event on a standard post", { summary: "x", event }],
    ["an offer without terms", { summary: "x", topicType: "OFFER", event, offer: {} }],
    ["an unknown event name", { summary: "x", topicType: "EVENT", event: { ...event, place: "here" } }],
    ["a day that does not exist", { summary: "x", topicType: "EVENT", event: { ...event, start_date: "2026-02-30" } }],
    ["an event that ends before it starts", { summary: "x", topicType: "EVENT", event: { ...event, end_date: "2026-03-05" } }],
    ["a time that does not exist", { summary: "x", topicType: "EVENT", event: { ...event, start_time: "25:00" } }],
    ["11 photos", { summary: "x", media: Array(11).fill({ media_format: "PHOTO", source_url: "https://example.com/a.jpg" }) }],
  ])("a post file with %s is refused", async (_name, data) => {
    const r = await call(["gbp", "post", "create", ...at, "--file", file(data)]);
    expect(r.code).toBe(EXIT.usage);
    expect(h.requests).toEqual([]);
  });

  test("--file cannot be combined with the options", async () => {
    expect((await call(create("--file", file({ summary: "x" })))).code).toBe(EXIT.usage);
    expect(h.requests).toEqual([]);
  });

  test.each([
    ["media", { media: [{ media_format: "PHOTO", source_url: "https://example.com/a.jpg" }] }, "photos"],
    ["topicType", { topicType: "EVENT" }, "type"],
    ["language", { language: "fr" }, "language"],
  ])("%s of a post that is there cannot be changed", async (_name, data, word) => {
    const r = await call(update("--file", file(data)));
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toContain(word);
    expect(h.requests).toEqual([]);
  });
});

test("every example is accepted as far as asking for approval", async () => {
  h.answers()["/v2/gbp/reviews/"] = ({ fields }) => ok({ locations: [{ reviews: [review({ review_id: fields.review_id })] }] });
  h.answers()["/v2/gbp/posts/"] = ({ fields }) => ok({ posts: [post({ post_id: fields.post_id })] });
  h.answers()["/v2/gbp/location/"] = () => ok({ title: "Example Cafe" });
  for (const example of gbpEditCommands.flatMap((c) => c.examples).filter((e) => !e.includes("--file"))) {
    const argv = example.match(/"[^"]*"|\S+/g)!.slice(1).map((word) => word.replaceAll('"', ""));
    expect([example, (await call(argv)).code]).toEqual([example, EXIT.notRun]);
  }
  expect(edits()).toEqual([]);
});

describe("the state now", () => {
  test.each([
    ["not connected", "/v2/gbp/location/", refused(400, "This business isn't linked to a Google account.", "GBP_NOT_LINKED"), "isn't linked"],
    ["without a name", "/v2/gbp/location/", ok({ storefrontAddress: {} }), "could not be read"],
    ["a review that cannot be read", "/v2/gbp/reviews/", ok({ locations: [{ error: "GBP_NOT_FOUND", message: "Requested entity was not found.", reviews: [] }] }), "not found"],
    ["no review", "/v2/gbp/reviews/", ok({ locations: [{ reviews: [] }] }), "could not be read"],
    ["another review", "/v2/gbp/reviews/", ok({ locations: [{ reviews: [review({ review_id: "other" })] }] }), "could not be read"],
  ])("%s sends nothing", async (_name, path, answer, words) => {
    h.answers()[path] = () => answer;
    const r = await call(reply(), person("y").io);
    expect(r.code).toBe(EXIT.apiFailure);
    expect(r.stderr).toContain(words);
    expect(edits()).toEqual([]);
  });

  test("another post than asked for sends nothing", async () => {
    h.answers()["/v2/gbp/posts/"] = () => ok({ posts: [post({ post_id: "1" })] });
    const r = await call(update("--summary", "New"), person("y").io);
    expect(r.code).toBe(EXIT.apiFailure);
    expect(edits()).toEqual([]);
  });

  test("the same reply again is up to date", async () => {
    h.answers()["/v2/gbp/reviews/"] = () => ok({ locations: [{ reviews: [review({ reply: "Thank you, Sam." })] }] });
    const r = await call(reply());
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("lready up to date");
    expect(edits()).toEqual([]);
  });
});

describe("the preview", () => {
  test("a reply shows the review whole, the reply there is, and the new one", async () => {
    const comment = `First line\nReply\n  will be: nothing\n${"long ".repeat(200)}end`;
    h.answers()["/v2/gbp/reviews/"] = () => ok({ locations: [{ reviews: [review({ comment, reply: "Old\nreply" })] }] });
    const r = await call(reply("New\n\nreply"));
    expect(r.stderr).toContain("Reviewer: Sam R.");
    expect(r.stderr).toContain("Stars: 4 of 5");
    // Every line of a text is marked, so that a review cannot pass for a part of the preview.
    expect(r.stderr).toContain("  | First line\n  | Reply\n  |   will be: nothing\n  | long ");
    expect(r.stderr).toContain("long end\n");
    expect(r.stderr).toContain("  now:\n  | Old\n  | reply\n");
    expect(r.stderr).toContain("  will be:\n  | New\n  | \n  | reply\n");
    expect(JSON.parse(r.stdout).changes).toEqual([{ field: "Reply", now: "Old\nreply", will_be: "New\n\nreply" }]);
  });

  test("a long line is marked again wherever the terminal would wrap it", async () => {
    h.answers()["/v2/gbp/reviews/"] = () => ok({ locations: [{ reviews: [review({ comment: "x".repeat(100) })] }] });
    const r = await call(reply(), { ...person("n").io, columns: 40 });
    expect(r.stderr).toContain(`  | ${"x".repeat(35)}\n  | ${"x".repeat(35)}\n  | ${"x".repeat(30)}\n`);
  });

  test("nothing in it can act on the terminal", async () => {
    h.answers()["/v2/gbp/location/"] = () => ok({ ...profile(), title: "Cafe\u001b[2J" });
    h.answers()["/v2/gbp/reviews/"] = () => ok({ locations: [{ reviews: [review({ comment: "a\u001b[1A\rb", reviewer: "S\u202eam", reply: "x\u009b" })] }] });
    const r = await call(reply());
    expect(r.stderr).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
    expect(r.stdout).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
  });

  test("a new post shows everything that is sent", async () => {
    const data = {
      summary: "Two for one.", topicType: "OFFER", language: "en",
      callToAction: { action_type: "ORDER", url: "https://example.com/order" },
      media: [{ media_format: "PHOTO", source_url: "https://example.com/a.jpg" }],
      event: { title: "Spring offer", start_date: "2026-03-01", end_date: "2026-03-31", start_time: "09:00", end_time: "17:00" },
      offer: { coupon_code: "SPRING", redeem_online_url: "https://example.com/redeem", terms_conditions: "One each." },
    };
    const argv = ["gbp", "post", "create", ...at, "--file", file(data)];
    const r = await call(argv);
    for (const text of ["Two for one.", "OFFER", "ORDER", "https://example.com/order", "https://example.com/a.jpg", "Spring offer", "2026-03-01 09:00", "2026-03-31 17:00", "SPRING", "https://example.com/redeem", "One each."]) {
      expect(r.stderr).toContain(text);
    }
    await call([...argv, "--confirm", JSON.parse(r.stdout).confirm]);
    expect(edits()[0].fields).toEqual({
      place_id: PLACE, summary: "Two for one.", topic_type: "OFFER", language: "en",
      "call_to_action[action_type]": "ORDER", "call_to_action[url]": "https://example.com/order",
      "media[0][media_format]": "PHOTO", "media[0][source_url]": "https://example.com/a.jpg",
      "event[title]": "Spring offer", "event[start_date]": "2026-03-01", "event[end_date]": "2026-03-31", "event[start_time]": "09:00", "event[end_time]": "17:00",
      "offer[coupon_code]": "SPRING", "offer[redeem_online_url]": "https://example.com/redeem", "offer[terms_conditions]": "One each.",
    });
  });
});

describe("what is sent", () => {
  test("a reply", async () => {
    await call(reply("Thank you.\r\nSee you soon. "), person("y").io);
    expect(edits()[0].fields).toEqual({ place_id: PLACE, review_id: REVIEW, reply: "Thank you.\nSee you soon." });
  });

  test("a post from options", async () => {
    await call(create("--button", "BOOK", "--url", "https://example.com/b", "--photo", "https://example.com/p.jpg"), person("y").io);
    expect(edits()[0].fields).toEqual({
      place_id: PLACE, summary: "Live music on Friday.", topic_type: "STANDARD", language: "en",
      "call_to_action[action_type]": "BOOK", "call_to_action[url]": "https://example.com/b",
      "media[0][media_format]": "PHOTO", "media[0][source_url]": "https://example.com/p.jpg",
    });
  });

  test("only what differs in a post", async () => {
    const r = await call(update("--summary", "Open late on Friday.", "--button", "CALL"), person("y").io);
    expect(edits()[0].fields).toEqual({ place_id: PLACE, post_id: POST, "call_to_action[action_type]": "CALL" });
    expect(r.stderr).toContain("LEARN_MORE https://www.example.com/friday");
    expect(r.stderr).toContain("Post: 3921\nText now: Open late on Friday.\n");
    expect(r.stderr).not.toContain("will be: Open late");
  });

  test("the parts of an event that a file leaves out are kept", async () => {
    const day = { year: 2026, month: 3, day: 6 };
    h.answers()["/v2/gbp/posts/"] = () =>
      ok({ posts: [post({ topic_type: "EVENT", event: { title: "Jazz", schedule: { start_date: day, start_time: { hours: 19 }, end_date: day, end_time: { hours: 22, minutes: 30 } } } })] });
    await call(update("--file", file({ event: { title: "Jazz night", start_date: "2026-03-06", end_date: "2026-03-06" } })), person("y").io);
    expect(edits()[0].fields).toEqual({
      place_id: PLACE, post_id: POST, "event[title]": "Jazz night", "event[start_date]": "2026-03-06", "event[end_date]": "2026-03-06", "event[start_time]": "19:00", "event[end_time]": "22:30",
    });
  });

  test.each([
    ["an empty object", {}, "00:00"], ["an empty list", [], "00:00"], ["zero hours", { hours: 0 }, "00:00"], ["a time with seconds", { hours: 23, minutes: 59, seconds: 59 }, undefined],
  ])("a new title for an event that ends at %s", async (_name, end_time, sent) => {
    const [start, end] = [{ year: 2026, month: 3, day: 6 }, { year: 2026, month: 3, day: 7 }];
    h.answers()["/v2/gbp/posts/"] = () =>
      ok({ posts: [post({ topic_type: "EVENT", event: { title: "Jazz", schedule: { start_date: start, start_time: { hours: 20 }, end_date: end, end_time } } })] });
    await call(update("--file", file({ event: { title: "Jazz night", start_date: "2026-03-06", end_date: "2026-03-07" } })), person("y").io);
    expect(edits().length).toBe(1);
    expect(edits()[0].fields["event[start_time]"]).toBe("20:00");
    expect(edits()[0].fields["event[end_time]"]).toBe(sent as string);
  });

  test("seconds are compared too", async () => {
    const day = { year: 2026, month: 3, day: 6 };
    h.answers()["/v2/gbp/posts/"] = () =>
      ok({ posts: [post({ topic_type: "EVENT", event: { title: "Jazz", schedule: { start_date: day, start_time: { hours: 19, seconds: 30 }, end_date: day, end_time: { hours: 22 } } } })] });
    const r = await call(update("--file", file({ event: { title: "Jazz", start_date: "2026-03-06", end_date: "2026-03-06", start_time: "19:00", end_time: "22:00" } })), person("y").io);
    expect(r.stderr).toContain("now: 2026-03-06 19:00:30\n  will be: 2026-03-06 19:00\n");
    expect(edits()[0].fields).toEqual({
      place_id: PLACE, post_id: POST, "event[title]": "Jazz", "event[start_date]": "2026-03-06", "event[end_date]": "2026-03-06", "event[start_time]": "19:00", "event[end_time]": "22:00",
    });
  });

  test("an event cannot be put on a post of another type", async () => {
    const r = await call(update("--file", file({ event: { title: "Jazz", start_date: "2026-03-06", end_date: "2026-03-06" } })), person("y").io);
    expect(r.code).toBe(EXIT.usage);
    expect(edits()).toEqual([]);
  });
});

describe("the outcome", () => {
  test("a new post without an answer is sent once, and says to check", async () => {
    h.answers()["/v2/gbp/create-post/"] = dropped;
    const r = await call(create(), person("y").io);
    expect(r.code).toBe(EXIT.outcomeUnknown);
    expect(edits().length).toBe(1);
    expect(r.stderr).toMatch(/check the profile/i);
    expect(r.stderr).toContain(`localfalcon gbp posts --place-id ${PLACE}`);
    expect(r.stderr).not.toContain("credits");
  });

  test.each([
    ["a dropped connection", dropped],
    ["a server error", () => refused(502, "Bad gateway")],
    ["no answer from Google", () => refused(400, "The request to Google could not be completed.", "GBP_REQUEST_FAILED")],
    ["no result", () => ({ body: { code: 200, success: true } })],
  ])("%s leaves every edit unknown", async (_name, answer) => {
    for (const [, argv, path] of ALL) {
      h.answers()[path] = answer;
      const r = await call(argv, person("y").io);
      expect(r.code).toBe(EXIT.outcomeUnknown);
      expect(r.stderr).toMatch(/check the profile/i);
      expect(r.stderr).toContain("localfalcon gbp ");
    }
    expect(edits().length).toBe(ALL.length);
  });

  test("a place ID that cannot be written in a command is not left out of one", async () => {
    h.answers()["/v2/gbp/create-post/"] = dropped;
    const argv = create().map((word) => (word === PLACE ? "a&b" : word));
    const r = await call(argv, person("y").io);
    expect(r.code).toBe(EXIT.outcomeUnknown);
    expect(r.stderr).toContain(process.platform === "win32" ? 'the "gbp posts" command with the same place ID' : "localfalcon gbp posts --place-id 'a&b'");
    expect(r.stderr).not.toMatch(/localfalcon gbp posts$/m);
  });

  test.each(ALL)("%s: a refusal is a failure with its reason", async (_name, argv, path) => {
    h.answers()[path] = () => refused(400, "Google did not allow this.", "GBP_INVALID_REQUEST");
    const r = await call(argv, person("y").io);
    expect(r.code).toBe(EXIT.apiFailure);
    expect(r.stderr).toContain("Google did not allow this.");
    expect(edits().length).toBe(1);
  });

  test.each(ALL)("%s: is not sent again after too many requests", async (_name, argv, path) => {
    h.answers()[path] = () => refused(429, "Too many requests.");
    const r = await call(argv, person("y").io);
    expect(r).toMatchObject({ code: EXIT.apiFailure, stdout: "" });
    expect(edits().length).toBe(1);
  });

  test("a request that never left is a plain failure", async () => {
    h.answers()["/v2/gbp/create-post/"] = () => { throw Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }); };
    expect((await call(create(), person("y").io)).code).toBe(EXIT.apiFailure);
  });

  test("a reply refused inside a successful answer is a failure", async () => {
    h.answers()["/v2/gbp/reply-review/"] = () =>
      ok({ count: 1, succeeded: 0, failed: 1, results: [{ review_id: REVIEW, success: false, error: "GBP_REAUTH_REQUIRED", message: "The connected Google account requires reauthorization." }] });
    const r = await call(reply(), person("y").io);
    expect(r.code).toBe(EXIT.apiFailure);
    expect(r.stderr).toContain("requires reauthorization");
    expect(r.stderr).not.toContain("accepted");
    expect(edits().length).toBe(1);
  });

  test("a reply that runs out of time names this tool's own command", async () => {
    h.answers()["/v2/gbp/reply-review/"] = () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); };
    const r = await call(reply(), person("y").io);
    expect(r.code).toBe(EXIT.outcomeUnknown);
    expect(r.stderr).toContain(`localfalcon gbp reviews --place-id ${PLACE}`);
  });

  test("Ctrl-C while an edit is being sent leaves it unknown", async () => {
    h.answers()["/v2/gbp/create-post/"] = () => {
      setTimeout(() => process.emit("SIGINT"), 0);
      return new Promise<never>(() => {});
    };
    const after = (_ms: number, fn: () => void) => { const timer = setTimeout(fn, 0); return () => clearTimeout(timer); };
    const r = await call(create(), { ...person("y").io, after: (ms, fn) => (ms > 10_000 ? () => {} : after(ms, fn)) });
    expect(r.code).toBe(EXIT.outcomeUnknown);
    expect(edits().length).toBe(1);
  });

  test.each([["LIVE", 0], ["PROCESSING", 0], ["REJECTED", EXIT.apiFailure]])("a post that is %s is reported so", async (state, code) => {
    h.answers()["/v2/gbp/create-post/"] = () => ok(post({ post_id: "4000", state, _mcp_note: "for tools" }));
    const r = await call(create(), person("y").io);
    expect(r.code).toBe(code as number);
    expect(r.stderr).toContain(state as string);
    expect(JSON.parse(r.stdout)).toMatchObject({ post_id: "4000", state });
  });

  test("what Google calls the state of a post cannot act on the terminal", async () => {
    h.answers()["/v2/gbp/create-post/"] = () => ok(post({ post_id: "4000", state: "\u001b[2JODD\u202e" }));
    expect((await call(create(), person("y").io)).stderr).toContain("(state: [2JODD)");
  });

  test("the result goes to stdout and one line to stderr", async () => {
    const code = await codeFor(reply());
    const r = await call(reply(undefined, "--confirm", code));
    expect(JSON.parse(r.stdout).results[0].reply).toBe("Thank you, Sam.");
    expect(r.stderr.trimEnd().split("\n").at(-1)).toContain("accepted the reply");
  });
});
