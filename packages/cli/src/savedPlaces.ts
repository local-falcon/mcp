import { fetchAllLocalFalconLocations } from "../../../localfalcon.js";

/** The parts of some text that the API's search can match. It drops every character other than plain letters, digits and spaces. */
function searchable(text: string): string[] {
  const parts = text.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const long = parts.filter((part) => part.length > 1);
  return long.length ? long : parts;
}

/**
 * One page of the saved locations that match some text, or that have exactly one place ID.
 * The API gives every location when nothing matches, so what does not match is left out here.
 * The best matches come first, so a page without any is the last one.
 */
export async function searchSavedPlaces(
  key: string,
  find: { text: string } | { placeId: string },
  size: string,
  token?: string,
  connected = false,
): Promise<any> {
  const exact = "placeId" in find;
  const asked = exact ? find.placeId : find.text.trim();
  const parts = searchable(asked);
  // A place ID with a dash or an underscore is only found by a part between them.
  const wanted = exact ? parts.sort((a, b) => b.length - a.length).slice(0, 1) : parts;
  const reply: any = await fetchAllLocalFalconLocations(key, wanted.join(" ") || asked, undefined, size, token, connected);
  if (!Array.isArray(reply?.data?.locations)) return reply;

  const has = (location: any, part: string) =>
    (exact ? [location?.place_id] : [location?.name, location?.address, location?.place_id, location?.store_code]).some(
      (value) => typeof value === "string" && value.toLowerCase().includes(part.toLowerCase()),
    );
  const similar = reply.data.locations.filter((location: any) => [...wanted, asked].some((part) => has(location, part)));
  const locations = exact ? similar.filter((location: any) => location.place_id === asked) : similar;
  // Text without a plain letter or digit cannot be searched for, so every page has to be looked at.
  const more = similar.length > 0 || !wanted.length;
  return { ...reply, data: { ...reply.data, locations, next_token: more && reply.data.next_token } };
}
