import { fetchLocalFalconGuardReport, fetchLocalFalconGuardReports } from "../../../../localfalcon.js";
import type { Command } from "../commands.js";
import { getCommand, listCommand, oneArgument, requirePlaceId, usage } from "./shared.js";

const menu = "Falcon Guard";

export const guardCommands: Command[] = [
  listCommand({
    path: ["guard", "list"],
    summary: "List monitored locations",
    examples: ["localfalcon guard list"],
    menu,
    columns: ["report_key", "place_id", "location.name", "status", "date_last"],
    text: ["location.name"],
    items: "reports",
    pageSize: { min: 3 },
    load: () => (key, size, token) =>
      fetchLocalFalconGuardReports(key, String(size), undefined, undefined, undefined, token),
  }),
  getCommand({
    path: ["guard", "get"],
    summary: "Show a monitored location's changes and figures",
    args: "<place-id>",
    fields: {},
    examples: ["localfalcon guard get ChIJexample123abc456"],
    menu,
    load(ctx) {
      const placeId = requirePlaceId(oneArgument(ctx, "place ID"));
      // The ID becomes part of the URL path, where "." and ".." would change the address.
      if (placeId === "." || placeId === "..") throw usage("Not a valid place ID.");
      return (key, fields) => fetchLocalFalconGuardReport(key, encodeURIComponent(placeId), undefined, undefined, fields);
    },
  }),
];
