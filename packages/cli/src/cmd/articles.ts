import { getLocalFalconKnowledgeBaseArticle, searchLocalFalconKnowledgeBase } from "../../../../localfalcon.js";
import type { Command } from "../commands.js";
import { getCommand, listCommand, oneArgument, usage } from "./shared.js";

const menu = "Help articles";

export const articleCommands: Command[] = [
  listCommand({
    path: ["help-articles", "search"],
    summary: "Search the help articles",
    args: "<text>",
    examples: ['localfalcon help-articles search "grid size"'],
    menu,
    columns: ["id", "title"],
    text: ["title"],
    items: "articles",
    load({ args }) {
      const text = args.join(" ").trim();
      if (!text) throw usage("Give some text to search for.");
      return (key, size, token) => searchLocalFalconKnowledgeBase(key, text, undefined, String(size), token);
    },
  }),
  getCommand({
    path: ["help-articles", "get"],
    summary: "Show one help article",
    args: "<id>",
    examples: ["localfalcon help-articles get 70"],
    menu,
    load(ctx) {
      // Search results write IDs as KB70; the address takes the number.
      const id = /^(?:KB)?(\d+)$/i.exec(oneArgument(ctx, "article ID"))?.[1];
      if (!id) throw usage("Not a valid article ID. It is a number, such as 70 or KB70.");
      return (key) => getLocalFalconKnowledgeBaseArticle(key, id);
    },
  }),
];
