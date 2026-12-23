import type { Command } from "./commands.js";

/** Something that can be picked instead of typing its ID. */
export type Choice = {
  value: string;
  label: string;
  hint?: string;
  /** Answers that go with it, to start a later question on. */
  suggest?: Record<string, string>;
};

export type Picker = {
  /** The list command whose results are picked from. */
  argv(answers: Record<string, { value: unknown } | undefined>): string[];
  choice(row: any): Choice;
  /** The rest is loaded when it is needed. Otherwise only the latest are offered. */
  all?: boolean;
  /** What the last item in the list says, for an ID that is not in it. */
  other: string;
  none: string;
  /** Puts what was loaded in order, where the list command does not promise one. */
  order?(a: any, b: any): number;
};

const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value) : "");
const joined = (...values: unknown[]) => values.map(text).filter(Boolean).join(" · ");

const locations: Picker = {
  argv: () => ["locations", "list"],
  choice: (row) => ({
    value: text(row.place_id),
    label: text(row.name) || text(row.place_id),
    hint: joined(row.address, row.platform === "apple" && "Apple Maps"),
    ...(row.platform === "apple" && { suggest: { platform: "apple" } }),
  }),
  all: true,
  other: "Enter a place ID",
  none: "You have no saved locations.",
};

/** What the commands for a live profile can be used on. */
const connected: Picker = {
  ...locations,
  argv: () => ["locations", "list", "--connected"],
  none: "None of your saved locations is connected to a Google account.",
};

const campaigns: Picker = {
  argv: () => ["campaigns", "list"],
  choice: (row) => ({
    value: text(row.report_key),
    label: text(row.name) || text(row.report_key),
    hint: joined(row.status, text(row.next_run_date) && `next run ${text(row.next_run_date)}`),
  }),
  all: true,
  other: "Enter a campaign key",
  none: "You have no campaigns.",
};

const reports: Picker = {
  argv: ({ type }) => ["reports", "list", ...(type ? ["--type", String(type.value)] : [])],
  choice: (row) => ({
    value: text(row.report_key),
    label: [text(row.location?.name), text(row.keyword) && `"${text(row.keyword)}"`].filter(Boolean).join(" ") || text(row.report_key),
    hint: joined(row.date ?? row.last_date, row.platform),
  }),
  other: "Enter a report key",
  none: "You have no reports of this type.",
};

const reviewsAnalysis: Picker = {
  argv: () => ["reviews-analysis", "list"],
  choice: (row) => ({ value: text(row.key ?? row.report_key), label: text(row.name) || text(row.key ?? row.report_key), hint: text(row.review_date) }),
  other: "Enter a report key",
  none: "You have no reviews analysis reports.",
};

const newestFirst = (a: any, b: any) => text(b.date_created).localeCompare(text(a.date_created));
const day = (value: unknown) => text(value).slice(0, 10);

const reviews: Picker = {
  argv: (answers) => ["gbp", "reviews", "--place-id", String(answers["place-id"]?.value)],
  choice: (row) => ({
    value: text(row.review_id),
    label: [text(row.reviewer) || "Not named", text(row.rating) && `${text(row.rating)} of 5`, text(row.comment)].filter(Boolean).join(" · "),
    hint: joined(!text(row.reply) && "unanswered", day(row.date_created)),
  }),
  order: newestFirst,
  other: "Enter a review ID",
  none: "This business has no reviews.",
};

const posts: Picker = {
  argv: (answers) => ["gbp", "posts", "--place-id", String(answers["place-id"]?.value)],
  choice: (row) => ({
    value: text(row.post_id),
    label: text(row.summary) || text(row.post_id),
    hint: joined(text(row.state).toLowerCase(), day(row.date_created)),
    // The question takes one line, so a text with more would lose its line breaks there.
    ...(text(row.summary) && !/[\r\n]/.test(text(row.summary)) && { suggest: { summary: text(row.summary) } }),
  }),
  order: newestFirst,
  other: "Enter a post ID",
  none: "This business has no posts.",
};

/** By the name of an argument or option. A command or group in front of the name makes an entry its own. */
const PICKERS: Record<string, Picker | undefined> = {
  "place-id": locations,
  "gbp place-id": connected,
  campaign: campaigns,
  "campaigns key": campaigns,
  "reports key": reports,
  "reviews-analysis key": reviewsAnalysis,
  "review-id": reviews,
  "post-id": posts,
  // This saves a place that is not there yet.
  "locations add place-id": undefined,
};

/** The entry for a name: the command's own, its group's, or the one every command shares. */
export function lookUp<T>(table: Record<string, T>, command: Pick<Command, "path">, name: string): T | undefined {
  const key = [`${command.path.join(" ")} ${name}`, `${command.path[0]} ${name}`, name].find((k) => k in table);
  return key === undefined ? undefined : table[key];
}

export const pickerFor = (command: Command, name: string) => lookUp(PICKERS, command, name);
