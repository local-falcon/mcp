import type { GbpPostMediaInput } from "../../../../localfalcon.js";
import type { Ctx, Option } from "../commands.js";
import type { Change } from "../confirm.js";
import { choiceValue, dateValue, ELSEWHERE, linkValue, listValue, objectValue, readFields, textValue, timeValue } from "./gbpInput.js";
import { objectIn, textIn, unreadable, type Planned } from "./gbpState.js";
import { usage } from "./shared.js";

const SUMMARY_MOST = 1500;
const MEDIA_MOST = 10;
const BUTTONS = ["BOOK", "ORDER", "SHOP", "LEARN_MORE", "SIGN_UP", "CALL"];
const TOPICS = ["STANDARD", "EVENT", "OFFER", "ALERT"];

const summary: Option = { type: "string", help: `Text of the post, up to ${SUMMARY_MOST} characters` };
const button: Record<string, Option> = {
  button: { type: "string", help: "Button on the post", choices: BUTTONS },
  url: { type: "string", help: "Where the button leads, an https address. CALL has none" },
};
const EVENT_HELP =
  'event {"title", "start_date", "end_date", "start_time", "end_time"} with dates as YYYY-MM-DD and optional times as HH:MM, ' +
  'offer {"coupon_code", "redeem_online_url", "terms_conditions"} with at least one of them';

export const createOptions: Record<string, Option> = {
  summary: { ...summary, help: `${summary.help} (required without --file)` },
  ...button,
  photo: { type: "string", help: "Photo on the post, an https address that Google can load" },
  topic: { type: "string", help: "Type of post, STANDARD unless set. Events and offers need --file", choices: ["STANDARD", "ALERT"] },
  language: { type: "string", help: "Language code, en unless set" },
  file: {
    type: "string",
    help: `Read the post from a JSON file instead of the options above. Its names are summary, topicType (${TOPICS.join(", ")}), language, ` +
      `callToAction {"action_type", "url"}, media [{"media_format", "source_url"}], ${EVENT_HELP}`,
  },
};

export const updateOptions: Record<string, Option> = {
  summary,
  ...button,
  file: { type: "string", help: `Read the changes from a JSON file instead of the options above. Its names are summary, callToAction {"action_type", "url"}, ${EVENT_HELP}` },
};

type Button = { action_type: string; url?: string };
type Event = { title: string; start_date: string; end_date: string; start_time?: string; end_time?: string };
type Offer = { coupon_code?: string; redeem_online_url?: string; terms_conditions?: string };
export type PostInput = { summary?: string; topicType?: string; language?: string; callToAction?: Button; media?: GbpPostMediaInput[]; event?: Event; offer?: Offer };

function readButton(value: unknown, type: string, address: string, label: string): Button {
  const given = objectValue(value, label, ["action_type", "url"]);
  const action_type = choiceValue(given.action_type, type, BUTTONS);
  if (action_type !== "CALL") return { action_type, url: linkValue(given.url, address) };
  if (given.url !== undefined) throw usage(`${address} is not used with CALL, which calls the business. Leave it out.`);
  return { action_type };
}

function readEvent(value: unknown): Event {
  const given = objectValue(value, '"event"', ["title", "start_date", "end_date", "start_time", "end_time"]);
  const time = (name: string) => (given[name] === undefined ? {} : { [name]: timeValue(given[name], `"event": ${name}`) });
  const event = {
    title: textValue(given.title, '"event": title'),
    start_date: dateValue(given.start_date, '"event": start_date'),
    end_date: dateValue(given.end_date, '"event": end_date'),
    ...time("start_time"),
    ...time("end_time"),
  };
  checkOrder(event);
  return event;
}

/** Without times only the days are compared. */
function checkOrder({ start_date, start_time, end_date, end_time }: Event): void {
  const sameDay = start_date === end_date;
  if (end_date < start_date || (sameDay && start_time && end_time && end_time <= start_time)) throw usage('"event" must end after it starts.');
}

function readOffer(value: unknown): Offer {
  const given = objectValue(value, '"offer"', ["coupon_code", "redeem_online_url", "terms_conditions"]);
  return Object.fromEntries(
    Object.entries(given).map(([name, v]) => [name, name === "redeem_online_url" ? linkValue(v, `"offer": ${name}`) : textValue(v, `"offer": ${name}`)]),
  );
}

function readMedia(value: unknown): GbpPostMediaInput[] {
  const media = listValue(value, '"media"', (entry, label) => {
    const given = objectValue(entry, label, ["media_format", "source_url"]);
    return { media_format: choiceValue(given.media_format, `${label}: media_format`, ["PHOTO", "VIDEO"]), source_url: linkValue(given.source_url, `${label}: source_url`) };
  });
  if (media.length > MEDIA_MOST) throw usage(`"media" can have at most ${MEDIA_MOST} entries.`);
  return media;
}

function buttonFromOptions({ opts }: Ctx): object {
  if (opts.button === undefined && opts.url === undefined) return {};
  if (opts.button === undefined) throw usage("--url needs --button.");
  return { callToAction: { action_type: opts.button, ...(opts.url !== undefined && { url: opts.url }) } };
}

/** The part of a post that can be both written and changed. */
function readCommon(given: Record<string, unknown>, fromFile: boolean): PostInput {
  return {
    ...(given.summary !== undefined && { summary: textValue(given.summary, fromFile ? '"summary"' : "--summary", SUMMARY_MOST) }),
    ...(given.callToAction !== undefined && {
      callToAction: fromFile
        ? readButton(given.callToAction, '"callToAction": action_type', '"callToAction": url', '"callToAction"')
        : readButton(given.callToAction, "--button", "--url", "--button"),
    }),
    ...(given.event !== undefined && { event: readEvent(given.event) }),
    ...(given.offer !== undefined && { offer: readOffer(given.offer) }),
  };
}

/** Reads and checks a new post. The type and language it would get by itself are filled in, so that they are shown. */
export async function readNewPost(ctx: Ctx): Promise<PostInput & { summary: string }> {
  const { opts } = ctx;
  const fromFile = opts.file !== undefined;
  const given = await readFields(
    ctx,
    ["summary", "topicType", "language", "callToAction", "media", "event", "offer"],
    { summary: "summary", callToAction: "button", url: "url", media: "photo", topicType: "topic", language: "language" },
    () => ({
      ...(opts.summary !== undefined && { summary: opts.summary }),
      ...buttonFromOptions(ctx),
      ...(opts.photo !== undefined && { media: [{ media_format: "PHOTO", source_url: linkValue(opts.photo, "--photo") }] }),
      ...(opts.topic !== undefined && { topicType: opts.topic }),
      ...(opts.language !== undefined && { language: opts.language }),
    }),
  );
  const common = readCommon(given, fromFile);
  if (common.summary === undefined) throw usage(`${fromFile ? '"summary"' : "--summary"} is required.`);
  const topicType = given.topicType === undefined ? "STANDARD" : choiceValue(given.topicType, '"topicType"', TOPICS);
  const languageLabel = fromFile ? '"language"' : "--language";
  const language = given.language === undefined ? "en" : textValue(given.language, languageLabel);
  if (!/^[a-z]{2,3}(-[a-z\d]{2,8})*$/i.test(language)) throw usage(`${languageLabel} must be a language code, such as en or pt-BR.`);

  const needs = { event: topicType === "EVENT" || topicType === "OFFER", offer: topicType === "OFFER" };
  for (const name of ["event", "offer"] as const) {
    if (needs[name] && !common[name]) throw usage(`A post of type ${topicType} needs "${name}".`);
    if (!needs[name] && common[name]) throw usage(`"${name}" is not used in a post of type ${topicType}. Set "topicType".`);
  }
  return { ...common, summary: common.summary, topicType, language, ...(given.media !== undefined && { media: readMedia(given.media) }) };
}

/** Reads and checks the changes to a post. */
export async function readPostChanges(ctx: Ctx): Promise<PostInput> {
  const given = await readFields(
    ctx,
    ["summary", "callToAction", "event", "offer", "media", "topicType", "language"],
    { summary: "summary", callToAction: "button", url: "url" },
    () => ({ ...(ctx.opts.summary !== undefined && { summary: ctx.opts.summary }), ...buttonFromOptions(ctx) }),
  );
  // Google keeps photos under addresses of its own, so which of them a new list leaves out cannot be told.
  if (given.media !== undefined) throw usage(`The photos of a post that is already there cannot be changed here: a new list would replace all of them. ${ELSEWHERE}`);
  if (given.topicType !== undefined) throw usage("The type of a post cannot be changed once it is there.");
  if (given.language !== undefined) throw usage("The language of a post cannot be changed once it is there.");
  return readCommon(given, ctx.opts.file !== undefined);
}

const buttonText = ({ action_type, url }: Button) => [action_type, url].filter(Boolean).join(" ");
const moment = (date: string, time?: string) => [date, time].filter(Boolean).join(" ");

/** What a post says, a line for each part. */
function parts(post: PostInput): Record<string, string | undefined> {
  const { event, offer } = post;
  return {
    Text: post.summary,
    Type: post.topicType,
    Button: post.callToAction && buttonText(post.callToAction),
    "Photos and videos": post.media?.map((m) => `${m.media_format} ${m.source_url}`).join("\n"),
    "Event title": event?.title,
    "Event start": event && moment(event.start_date, event.start_time),
    "Event end": event && moment(event.end_date, event.end_time),
    "Offer code": offer?.coupon_code,
    "Offer address": offer?.redeem_online_url,
    "Offer terms": offer?.terms_conditions,
    Language: post.language,
  };
}

function changesBetween(now: PostInput, next: PostInput): Change[] {
  const before = parts(now);
  return Object.entries(parts(next)).flatMap(([field, text]) =>
    text === undefined || text === before[field] ? [] : [{ field, now: before[field] ?? null, next: text }],
  );
}

export const planNewPost = (post: PostInput): Planned => ({ changes: changesBetween({}, post), send: post });

const what = "a post";
const two = (n: unknown, width = 2) => {
  if (n !== undefined && n !== null && !/^\d+$/.test(String(n))) throw unreadable(what);
  return String(n ?? 0).padStart(width, "0");
};

function eventNow(value: unknown): Event | undefined {
  const event = objectIn(value, what);
  if (!Object.keys(event).length) return;
  const schedule = objectIn(event.schedule, what);
  const date = (name: string) => {
    const d = objectIn(schedule[name], what);
    return `${two(d.year, 4)}-${two(d.month)}-${two(d.day)}`;
  };
  const time = (name: string) => {
    if (schedule[name] === undefined || schedule[name] === null || schedule[name] === false) return {};
    const t = objectIn(schedule[name], what);
    return { [name]: `${two(t.hours)}:${two(t.minutes)}${Number(t.seconds) ? `:${two(t.seconds)}` : ""}` };
  };
  return { title: textIn(event.title, what) ?? "", start_date: date("start_date"), end_date: date("end_date"), ...time("start_time"), ...time("end_time") };
}

function postNow(post: Record<string, unknown>): PostInput {
  const text = (value: unknown) => textIn(value, what) ?? undefined;
  const cta = objectIn(post.call_to_action, what);
  const offer = objectIn(post.offer, what);
  return {
    summary: text(post.summary),
    ...(text(cta.action_type) && { callToAction: { action_type: text(cta.action_type)!, url: text(cta.url) } }),
    event: eventNow(post.event),
    offer: { coupon_code: text(offer.coupon_code), redeem_online_url: text(offer.redeem_online_url), terms_conditions: text(offer.terms_conditions) },
  };
}

/**
 * An event as it is sent: whole, except for a time with seconds that stays as it is. Seconds cannot be
 * sent, and a time that is left out is kept.
 */
function eventToSend({ start_time, end_time, ...event }: Event, now?: Event): Event {
  const kept = (time?: string, before?: string) => time === before && /:\d\d:/.test(time ?? "");
  return { ...event, ...(!kept(start_time, now?.start_time) && { start_time }), ...(!kept(end_time, now?.end_time) && { end_time }) };
}

/** What changes in a post. An event or an offer is one value to Google, so it is shown whole wherever it changes. */
export function planPostChanges(given: PostInput, post: Record<string, unknown>): Planned {
  const now = postNow(post);
  const type = String(post.topic_type);
  if (given.event && type !== "EVENT" && type !== "OFFER") throw usage('"event" can only be changed in a post that is an event or an offer.');
  if (given.offer && type !== "OFFER") throw usage('"offer" can only be changed in a post that is an offer.');
  const next: PostInput = {
    ...given,
    ...(given.event && { event: { ...now.event, ...given.event } }),
    ...(given.offer && { offer: { ...now.offer, ...given.offer } }),
  };
  if (next.event) checkOrder(next.event);
  const differs = (name: "summary" | "callToAction" | "event" | "offer") => changesBetween(now, { [name]: next[name] }).length > 0;
  const send = Object.fromEntries((["summary", "callToAction", "event", "offer"] as const).filter((name) => next[name] !== undefined && differs(name)).map((name) => [name, next[name]]));
  if (send.event) send.event = eventToSend(next.event!, now.event);
  return { about: [["Post", String(post.post_id)], ["Text now", now.summary ?? "(no text)"]], changes: changesBetween(now, next), send };
}
