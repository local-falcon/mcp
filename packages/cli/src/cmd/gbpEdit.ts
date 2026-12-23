import { createGbpPost, replyToGbpReviews, updateGbpHours, updateGbpLocation, updateGbpPost } from "../../../../localfalcon.js";
import { callChange, UNCONFIRMED, withReason } from "../api.js";
import type { Command, Ctx, Option } from "../commands.js";
import { getApiKey } from "../config.js";
import { confirm, emitSent, lateReply, nothingSent } from "../credits.js";
import { CliError, EXIT } from "../errors.js";
import { emit, safeText } from "../output.js";
import { personPresent } from "../person.js";
import { neededCommand } from "../shell.js";
import { printAndFail, withInterrupt, type Interrupt } from "../wait.js";
import { menu } from "./gbp.js";
import { hoursOptions, planHours, readHours } from "./gbpHours.js";
import { textValue } from "./gbpInput.js";
import { createOptions, planNewPost, planPostChanges, readNewPost, readPostChanges, updateOptions } from "./gbpPosts.js";
import { showEdit } from "./gbpPreview.js";
import { planProfile, profileOptions, readProfileChanges } from "./gbpProfile.js";
import { addressText, readLocation, readPost, readReview, stable, textIn, type Edit, type Planned } from "./gbpState.js";
import { dataOf, oneArgument, requirePlaceId, usage } from "./shared.js";

const REPLY_MOST = 4096;
// Longer than the shared client waits for any of these, with the time a retry takes.
const TIMEOUT_MS = 150_000;

type EditSpec = {
  /** The heading of the preview. */
  action: string;
  /** Starts a sentence, as in "The reply". */
  what: string;
  /** The read that shows whether it went through, after "gbp". */
  check: "posts" | "profile" | "reviews";
  /** The review or post. */
  target?: string;
  /** Works out what changes from the live profile, and from whatever else it reads. */
  plan(location: Record<string, unknown>, key: string): Planned | Promise<Planned>;
  /** The only place the edit is sent. */
  send(key: string, values: any): Promise<unknown>;
  /** One line on what came of it, or a failure if it was not accepted. Undefined means that the answer does not say. */
  outcome(data: any): string | CliError | undefined;
  /** Prints what was changed instead of the answer, which is the whole profile. */
  brief?: boolean;
};

/** Refusals that say Google gave no clear answer, so it may have taken the edit. */
const UNCLEAR = new Set<unknown>(["GBP_REQUEST_FAILED", "GBP_NOT_AVAILABLE"]);
const isUnclear = (code: unknown, message: unknown) => UNCLEAR.has(code) || /request( to Google)? could not be completed/i.test(String(message));

/** The shared client wraps a lost connection in an error written for its tools. What happened is in its cause. */
const unwrapped = (error: any): never => {
  throw error?.status === undefined && error?.cause ? error.cause : error;
};

/**
 * Shows an edit and sends it: with --yes right away, and otherwise once a person at the terminal has
 * said yes and nothing has changed meanwhile. With --dry-run it is only shown.
 */
async function runEdit(ctx: Ctx, place: string, spec: EditSpec, interrupt: Interrupt): Promise<void> {
  const { io, opts } = ctx;
  const { key } = getApiKey(io);

  const look = () => interrupt.race(async () => {
    const location = await readLocation(io, key, place);
    const { about = [], changes, removed = [], notes = [], send } = await spec.plan(location, key);
    const business = { place_id: place, name: textIn(location.title, "a profile")!, address: addressText(location.storefrontAddress) };
    const edit: Edit = { action: spec.action, business, target: spec.target, about, changes, send };
    return { edit, removed, notes };
  }, nothingSent);

  const { edit, removed, notes } = await look();
  if (!edit.changes.length) {
    await emit(ctx, { status: "up_to_date", business: edit.business, action: edit.action });
    io.err("Already up to date. Nothing was sent.\n");
    return;
  }
  showEdit(io, edit, notes, removed);
  if (removed.length) {
    throw usage("Nothing was sent, because this would remove what is listed above. Add that to the new values to keep it. To remove it, use Google or the Local Falcon web app.");
  }
  if (opts["dry-run"]) {
    await emit(ctx, { status: "dry_run", action: edit.action, business: edit.business, changes: edit.changes.map(({ field, now, next }) => ({ field, now, will_be: next })) });
    io.err("Nothing was sent. To send it, use --yes in place of --dry-run.\n");
    return;
  }
  if (!opts.yes) {
    if (!personPresent(io)) throw new CliError("Without a terminal, add --yes to send this. Nothing was sent.", EXIT.notRun);
    if (!(await confirm(ctx, interrupt))) throw new CliError("Not approved. Nothing was sent.", EXIT.notRun);

    // The question can stay open for a long time, so what it was about is read again.
    const changed = () => new CliError("What is on Google has changed since this was shown. Nothing was sent. Run the command again to see it as it is now.", EXIT.notRun);
    const again = await look().catch((error) => {
      // It was accepted a moment ago, so only what is on Google can be why it is refused now.
      throw error instanceof CliError && error.exit === EXIT.usage ? changed() : error;
    });
    if (stable(again.edit) !== stable(edit) || again.removed.length) throw changed();
  }
  if (interrupt.pressed) nothingSent();

  // From here on, no failure may read as "nothing happened" unless the edit was refused.
  const check = neededCommand(`gbp ${spec.check}`, "the same place ID", ["--place-id", place]);
  const unknown = (reason = "", detail?: object) =>
    new CliError(withReason(`${spec.what} may have gone through. Check the profile before doing this again: ${check}`, reason && `\n${reason}`), EXIT.outcomeUnknown, detail);
  const sending = callChange(io, TIMEOUT_MS, () => spec.send(key, edit.send).catch(unwrapped), unknown, (error: any) => isUnclear(error?.codeDesc, error?.serverMessage));
  const reply = await interrupt.race(() => sending, () => lateReply(io, sending, () => unknown()));

  const data = dataOf(io, reply);
  const outcome = spec.outcome(data);
  if (outcome === undefined) throw unknown(UNCONFIRMED);
  if (outcome instanceof CliError) {
    if (outcome.exit === EXIT.outcomeUnknown) throw unknown(outcome.message);
    return printAndFail(ctx, data, outcome);
  }
  io.wentThrough(spec.what);
  const { business, changes } = edit;
  const result = spec.brief ? { status: "accepted", business, changes: changes.map(({ field, now, next }) => ({ field, was: now ?? null, now: next ?? null })) } : data;
  await emitSent(ctx, interrupt, spec.what, result);
  io.err(`${safeText(outcome)}\n`);
}

/** Google can hold a post back or reject it, and says so in its state. */
function postOutcome(done: string) {
  return (data: any): string | CliError | undefined => {
    if (!data?.post_id) return undefined;
    const state = data.state ? String(data.state) : "not given";
    if (state === "REJECTED") return new CliError(`Google rejected the post (state: ${state}). It is not shown to the public.`, EXIT.apiFailure);
    if (state === "LIVE") return `${done} (state: ${state}).`;
    return `${done}, but it may not be public yet: Google can review a post first (state: ${state}).`;
  };
}

const profileOutcome = (data: any) =>
  data && typeof data === "object" && !Array.isArray(data) && !("success" in data) ? "Google accepted the change. It can take a while to show, and Google may review it first." : undefined;

/** The answer to a reply can be a success and hold a refusal. One about another review says nothing about this one. */
function replyOutcome(id: string) {
  return (data: any): string | CliError | undefined => {
    const result = Array.isArray(data?.results) ? data.results.find((entry: any) => entry?.review_id === id) : undefined;
    if (!result) return undefined;
    if (result.success === true && !(Number(data.failed) > 0)) return "Google accepted the reply. It can take a while to show, and Google may review it first.";
    const reason = typeof result.message === "string" && result.message.trim() ? result.message.trim() : "Google did not accept it.";
    if (isUnclear(result.error, result.message)) return new CliError(`Local Falcon said: ${reason}`, EXIT.outcomeUnknown);
    return new CliError(`The reply was not posted. ${reason}`, EXIT.apiFailure);
  };
}

const editOptions: Record<string, Option> = {
  yes: { type: "boolean", help: "Send it without asking. Needed without a terminal" },
  "dry-run": { type: "boolean", help: "Show what would change, and send nothing" },
};

function editCommand(spec: Omit<Command, "menu" | "run"> & { read(ctx: Ctx, place: string): EditSpec | Promise<EditSpec> }): Command {
  const { read, options, ...command } = spec;
  return {
    ...command,
    menu,
    options: { "place-id": { type: "string", help: "A location connected to your Google account", required: true }, ...options, ...editOptions },
    run: (ctx) => withInterrupt(async (interrupt) => {
      const place = requirePlaceId(ctx.opts["place-id"] as string);
      if (place.includes(",")) throw usage("Only one place ID at a time is supported.");
      await runEdit(ctx, place, await read(ctx, place), interrupt);
    }),
  };
}

/** The ID of a review or post. Their forms are Google's own, so only what no ID can have is refused. */
function idArgument(ctx: Ctx, noun: string): string {
  const id = oneArgument(ctx, noun);
  if (!/^[\x21-\x7e]{1,512}$/.test(id)) throw usage(`Not a valid ${noun}.`);
  return id;
}

const example = "--place-id ChIJexample123abc456";

export const gbpEditCommands: Command[] = [
  editCommand({
    path: ["gbp", "reply"],
    summary: "Reply to a Google review, or change the reply",
    args: "<review-id>",
    options: { text: { type: "string", help: `The reply, up to ${REPLY_MOST} characters`, required: true } },
    examples: [`localfalcon gbp reply AbFvOqExample ${example} --text "Thank you for the kind words." --yes`],
    read(ctx, place) {
      const id = idArgument(ctx, "review ID");
      const text = textValue(ctx.opts.text, "--text", REPLY_MOST);
      return {
        action: "Reply to a review",
        what: "The reply",
        check: "reviews",
        target: id,
        async plan(_location, key) {
          const review = await readReview(ctx.io, key, place, id);
          const part = (name: string) => textIn(review[name], "a review");
          const now = part("reply");
          return {
            about: [
              ["Reviewer", part("reviewer") ?? "(not named)"],
              ["Stars", review.rating ? `${review.rating} of 5` : "(not given)"],
              ["Review", part("comment") ?? "(no text)"],
            ],
            changes: now === text ? [] : [{ field: "Reply", now, next: text }],
            send: { reply: text },
          };
        },
        send: (key, { reply }) => replyToGbpReviews(key, { placeId: place, reviewId: id, reply }),
        outcome: replyOutcome(id),
      };
    },
  }),
  editCommand({
    path: ["gbp", "post", "create"],
    summary: "Publish a post on a Business Profile",
    options: createOptions,
    examples: [
      `localfalcon gbp post create ${example} --summary "Live music on Friday." --button LEARN_MORE --url https://www.example.com/music`,
      `localfalcon gbp post create ${example} --file post.json`,
    ],
    async read(ctx, place) {
      const post = await readNewPost(ctx);
      return {
        action: "Publish a new post",
        what: "The post",
        check: "posts",
        plan: () => planNewPost(post),
        send: (key, values) => createGbpPost(key, place, values),
        outcome: postOutcome("Google has the post"),
      };
    },
  }),
  editCommand({
    path: ["gbp", "post", "update"],
    summary: "Change the text, button, event or offer of a post",
    args: "<post-id>",
    options: updateOptions,
    examples: [`localfalcon gbp post update 1234567890 ${example} --summary "Live music on Saturday."`],
    async read(ctx, place) {
      const id = idArgument(ctx, "post ID");
      const given = await readPostChanges(ctx);
      return {
        action: "Change a post",
        what: "The change to the post",
        check: "posts",
        target: id,
        plan: async (_location, key) => planPostChanges(given, await readPost(ctx.io, key, place, id)),
        send: (key, values) => updateGbpPost(key, place, id, values),
        outcome: postOutcome("Google has the change"),
      };
    },
  }),
  editCommand({
    path: ["gbp", "profile", "update"],
    summary: "Change the description, phone, website or other details",
    options: profileOptions,
    examples: [`localfalcon gbp profile update ${example} --phone "(814) 555-0100"`, `localfalcon gbp profile update ${example} --file changes.json`],
    async read(ctx, place) {
      const given = await readProfileChanges(ctx);
      return {
        action: "Change the Business Profile",
        what: "The change to the profile",
        check: "profile",
        plan: (location) => planProfile(given, location),
        send: (key, { updates }) => updateGbpLocation(key, place, { updates }),
        outcome: profileOutcome,
        brief: true,
      };
    },
  }),
  editCommand({
    path: ["gbp", "hours", "update"],
    summary: "Change the opening hours, or the hours of single dates",
    options: hoursOptions,
    examples: [`localfalcon gbp hours update ${example} --file hours.json`],
    async read(ctx, place) {
      const given = await readHours(ctx);
      return {
        action: "Change the opening hours",
        what: "The change to the hours",
        check: "profile",
        plan: (location) => planHours(given, location),
        send: (key, { regular, special }) => updateGbpHours(key, place, { regular, special }),
        outcome: profileOutcome,
        brief: true,
      };
    },
  }),
];
