import type { Command, Option } from "./commands.js";
import { lookUp } from "./pickers.js";
import { oneLine } from "./prompts.js";

export type Answer = { value: string | boolean | string[]; shown: string; suggest?: Record<string, string> };
/** What has been answered, by the name of the argument or option. */
export type Answers = Record<string, Answer | undefined>;

export type Field = {
  name: string;
  label: string;
  help?: string;
  /** Missing for an argument. */
  option?: Option;
  many?: boolean;
};

/** For scripts, or decided here: a person sees the result, and is asked about its cost by the command. */
const NOT_ASKED = new Set(["yes", "json", "format", "fields", "full", "out", "max-credits", "timeout", "file", "key", "wait", "map", "dry-run"]);

const SCAN = ["place-id", "keyword", "platform", "grid", "radius", "ai-analysis"];

/** What is asked for, in order, where that is more than the arguments and required options. `only` offers nothing else, and `oneOf` needs at least one of the rest. */
const ASK: Record<string, { ask: string[]; only?: boolean; oneOf?: boolean }> = {
  "scan run": { ask: SCAN },
  "scan estimate": { ask: ["grid", "ai-analysis"], only: true },
  "campaigns create": { ask: ["name", "place-id", "keyword", "grid", "radius", "frequency", "start-date", "start-time", "ai-analysis"] },
  "reports list": { ask: ["type"] },
  "reports get": { ask: ["type", "key"] },
  "gbp reply": { ask: ["place-id", "review-id", "text"] },
  "gbp post create": { ask: ["place-id", "summary"] },
  "gbp post update": { ask: ["place-id", "post-id", "summary"] },
  "gbp profile update": { ask: ["place-id"], oneOf: true },
  "gbp hours update": { ask: ["place-id", "file"] },
};

const SEVERAL = new Set(["campaigns create place-id"]);

const LABELS: Record<string, string> = {
  "place-id": "Location",
  "locations add place-id": "Place ID",
  "reports key": "Report",
  "reviews-analysis key": "Report",
  "campaigns key": "Campaign",
  "locations search name": "Business name",
  "help-articles text": "Search for",
  "help-articles id": "Article ID",
  "campaigns get run": "Run date",
  "ai-analysis": "AI Analysis",
  "review-id": "Review",
  "post-id": "Post",
  "gbp reply text": "Reply",
  summary: "Text",
  url: "Button address",
  photo: "Photo address",
  topic: "Type of post",
  lat: "Latitude",
  lng: "Longitude",
  all: "All results",
};

const HELP: Record<string, string> = {
  "place-id": "One of your saved locations",
  "locations add place-id": 'The ID of the business on Google or Apple Maps, which "Find a business" shows',
  "reports type": "Type of report",
  "reports get type": "Type of report",
  "gbp post update summary": "The new text, or the text as it is to change something else",
  "gbp post create topic": "STANDARD unless set. Events and offers can only be posted from a file, on the command line",
  "gbp hours update file": "Path of a JSON file with the new hours. \"localfalcon gbp hours update --help\" describes it",
  "help-articles id": "The number shown in the search results, such as 70",
};

const CHOICES: Record<string, string> = {
  google: "Google Maps",
  apple: "Apple Maps",
  gaio: "Google AI Overviews",
  aimode: "Google AI Mode",
  chatgpt: "ChatGPT",
  gemini: "Gemini",
  grok: "Grok",
  mi: "miles",
  km: "kilometers",
};

/** "start-date" as "Start date". */
const readable = (name: string) => name.replaceAll("-", " ").replace(/^./, (c) => c.toUpperCase()).replace(/\bid\b/gi, "ID");

/** An option's help without what only matters on a command line. */
const plainHelp = (help: string) =>
  help.replace(/\s*\(required without --file\)/, "").replace(/--([a-z-]+)/g, (_, name: string) => name.replaceAll("-", " "));

/** A choice as it is shown. */
export const choiceName = (field: string, choice: string) => (field === "grid" ? `${choice} x ${choice}` : (CHOICES[choice] ?? choice.replaceAll("-", " ")));

/** What a command takes: `asked` one after another, and `more` only if the person wants to, or with `oneOf` until there is one. */
export function fieldsOf(command: Command): { asked: Field[]; more: Field[]; oneOf: boolean } {
  const args = [...(command.args ?? "").matchAll(/<([^>]+)>(\.{3})?/g)];
  const names = [...new Set(args.map(([, name]) => name))];
  const options = Object.keys(command.options).filter((name) => !NOT_ASKED.has(name));
  const own = ASK[command.path.join(" ")];
  const required = [...names, ...options.filter((name) => command.options[name].required)];
  const asked = [...new Set([...(own?.ask ?? []), ...required])];

  const field = (name: string): Field => {
    const option = names.includes(name) ? undefined : command.options[name];
    return {
      name,
      option,
      label: lookUp(LABELS, command, name) ?? readable(name),
      help: lookUp(HELP, command, name) ?? (option && plainHelp(option.help)),
      many: (!option && args.some(([, n, dots]) => n === name && dots)) || SEVERAL.has(`${command.path.join(" ")} ${name}`),
    };
  };
  return { asked: asked.map(field), more: own?.only ? [] : options.filter((name) => !asked.includes(name)).map(field), oneOf: own?.oneOf === true };
}

const listed = (value: Answer["value"]) => (Array.isArray(value) ? value : [String(value)]);

/** The command line that gives a command these answers. */
export function argvFor(command: Command, answers: Answers): string[] {
  const { asked, more } = fieldsOf(command);
  const args = asked.filter((f) => !f.option).flatMap((f) => (answers[f.name] ? listed(answers[f.name]!.value) : []));
  const options = Object.keys(command.options).flatMap((name) => {
    const answer = [...asked, ...more].some((f) => f.option && f.name === name) ? answers[name] : undefined;
    if (!answer || answer.value === false || answer.value === command.options[name].default) return [];
    if (answer.value === true) return [`--${name}`];
    const value = listed(answer.value).join(",");
    // A value that starts with a dash would be read as another option.
    return value.startsWith("-") ? [`--${name}=${value}`] : [`--${name}`, value];
  });
  if (command.options.wait && command.credits) options.push("--wait");
  if (command.options.map && (answers.type?.value ?? command.options.type?.default) === "scan") options.push("--map");
  return args.some((arg) => arg.startsWith("-")) ? [...command.path, ...options, "--", ...args] : [...command.path, ...args, ...options];
}

/** The answers so far, one to a line. */
export function answerLines(command: Command, answers: Answers): string[] {
  const { asked, more } = fieldsOf(command);
  const given = [...asked, ...more].flatMap((f) => (answers[f.name] ? [[f.label, answers[f.name]!.shown]] : []));
  const width = Math.max(0, ...given.map(([label]) => label.length));
  return given.map(([label, shown]) => `   ${label.padEnd(width)}   ${oneLine(shown)}`);
}
