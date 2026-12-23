import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

export const NOTICES_FILE = "THIRD-PARTY-NOTICES.txt";

/** The folder of the package a bundled module is from, or nothing for the tool's own code. */
function packageFolder(id: string): string | undefined {
  return /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(id.replace(/^\0/, "").replaceAll("\\", "/"))?.[0];
}

/** The part of a README under its licence heading. */
function licenceSection(readme: string): string | undefined {
  const [, section] = /^(?:#+ *licen[cs]e *#*|licen[cs]e *\n[-=]{3,}) *\n([\s\S]*?)(?=\n#+ |$(?![\s\S]))/im.exec(readme.replaceAll("\r\n", "\n")) ?? [];
  // Link targets of the README follow its last section.
  return section?.replace(/^\[[^\]]+\]:.*$/gm, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

/** The licence of a package with its copyright line, from the package itself. Not finding both is a failure: its code may not be passed on without them. */
export function licenceOf(folder: string): { name: string; version: string; text: string } {
  const { name, version } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
  const files = readdirSync(folder).sort();
  const read = (pattern: RegExp) => files.filter((file) => pattern.test(file)).map((file) => readFileSync(join(folder, file), "utf8").replaceAll("\r\n", "\n"));
  const texts = read(/^(licen[cs]e|copying)\b/i);
  if (!texts.length) texts.push(...read(/^readme\b/i).flatMap((readme) => licenceSection(readme) ?? []));
  const text = [...texts, ...read(/^notice\b/i)].map((part) => part.trim()).join("\n\n");
  if (!/copyright (\(c\)|©|\d{4})/i.test(text) || !/permission|licen[cs]ed under/i.test(text)) {
    throw new Error(`${name} is in the bundle, but no license text with a copyright line was found in ${folder}.`);
  }
  return { name, version, text };
}

/** The licences of the packages that some bundled modules are from. */
export function noticesFor(moduleIds: string[]): string {
  const folders = [...new Set(moduleIds.flatMap((id) => packageFolder(id) ?? []))];
  const licences = folders.map(licenceOf).sort((a, b) => (a.name < b.name ? -1 : 1));
  const line = "-".repeat(72);
  return [
    "dist/cli.js contains code from the packages below, under these licenses.\n",
    ...licences.map(({ name, version, text }) => `${line}\n${name} ${version}\n\n${text}\n`),
  ].join("\n");
}

/** Writes the licences of what is really in the bundle next to it, and fails the build if one is missing. */
export function thirdPartyNotices(): Plugin {
  let notices = "";
  return {
    name: "third-party-notices",
    generateBundle(_options, bundle) {
      const modules = Object.values(bundle).flatMap((file) => (file.type === "chunk" ? Object.entries(file.modules) : []));
      notices = noticesFor(modules.filter(([, module]) => module.renderedLength > 0).map(([id]) => id));
    },
    writeBundle({ dir }) {
      writeFileSync(join(dir!, NOTICES_FILE), notices);
    },
  };
}
