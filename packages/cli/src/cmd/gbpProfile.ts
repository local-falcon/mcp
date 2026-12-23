import type { Ctx, Option } from "../commands.js";
import type { Change } from "../confirm.js";
import { choiceValue, ELSEWHERE, linkValue, listValue, objectValue, phoneValue, readFields, textValue } from "./gbpInput.js";
import { addressText, listIn, objectIn, textIn, type Planned } from "./gbpState.js";
import { usage } from "./shared.js";

const DESCRIPTION_MOST = 750;
/** The type of a business that goes to its customers. Google shows no address for it. */
const HIDDEN = "CUSTOMER_LOCATION_ONLY";
const ADDRESS = ["addressLines", "sublocality", "locality", "administrativeArea", "postalCode", "regionCode"];
const FIELDS = ["title", "websiteUri", "phoneNumbers", "profile", "storefrontAddress", "serviceArea", "labels"];
/** Google overwrites the first two as a whole, and they have no names to match entries by. */
const NOT_HERE: Record<string, string> = {
  categories: `Categories cannot be changed here. ${ELSEWHERE}`,
  serviceItems: `Services cannot be changed here. ${ELSEWHERE}`,
  moreHours: `These hours cannot be changed here. ${ELSEWHERE}`,
  regularHours: 'Hours are changed with "localfalcon gbp hours update".',
  specialHours: 'Hours are changed with "localfalcon gbp hours update".',
};

export const profileOptions: Record<string, Option> = {
  description: { type: "string", help: `Description of the business, up to ${DESCRIPTION_MOST} characters` },
  phone: { type: "string", help: "Main phone number" },
  website: { type: "string", help: "Website, an https address" },
  file: {
    type: "string",
    help:
      'Read the changes from a JSON file instead of the options above. Its names are Google\'s: title, websiteUri, phoneNumbers {"primaryPhone", "additionalPhones"}, ' +
      `profile {"description"}, storefrontAddress {${ADDRESS.map((name) => `"${name}"`).join(", ")}}, ` +
      'serviceArea {"businessType", "places": {"placeInfos": [{"placeName", "placeId"}]}}, labels. A list must have everything that is in it now',
  },
};

type Place = { placeName: string; placeId: string };
export type ProfileInput = {
  title?: string;
  websiteUri?: string;
  phoneNumbers?: { primaryPhone?: string; additionalPhones?: string[] };
  profile?: { description: string };
  storefrontAddress?: Record<string, string | string[]>;
  serviceArea?: { businessType?: string; places?: { placeInfos: Place[] } };
  labels?: string[];
};

/** Reads the names that are given of an object, each in its own way. */
function readParts<T>(value: unknown, label: string, readers: Record<string, (value: unknown, label: string) => unknown>): T {
  const given = objectValue(value, label, Object.keys(readers));
  return Object.fromEntries(Object.entries(given).map(([name, v]) => [name, readers[name](v, `${label}: ${name}`)])) as T;
}

const text = (value: unknown, label: string) => textValue(value, label);
const READERS: Record<string, (value: unknown, label: string) => unknown> = {
  title: text,
  websiteUri: linkValue,
  phoneNumbers: (value, label) => readParts(value, label, { primaryPhone: phoneValue, additionalPhones: (v, l) => listValue(v, l, phoneValue) }),
  profile: (value, label) => readParts(value, label, { description: (v, l) => textValue(v, l, DESCRIPTION_MOST) }),
  storefrontAddress: (value, label) =>
    readParts(value, label, Object.fromEntries(ADDRESS.map((name) => [name, name === "addressLines" ? (v: unknown, l: string) => listValue(v, l, text) : text]))),
  serviceArea: (value, label) =>
    readParts(value, label, {
      businessType: (v, l) => choiceValue(v, l, [HIDDEN, "CUSTOMER_AND_BUSINESS_LOCATION"]),
      places: (v, l) => readParts(v, l, {
        placeInfos: (infos, own) => listValue(infos, own, (entry, each) => {
          const { placeName, placeId } = objectValue(entry, each, ["placeName", "placeId"]);
          return { placeName: textValue(placeName, `${each}: placeName`), placeId: textValue(placeId, `${each}: placeId`) };
        }),
      }),
    }),
  labels: (value, label) => listValue(value, label, text),
};

/** Reads and checks the changes to a profile. */
export async function readProfileChanges(ctx: Ctx): Promise<ProfileInput> {
  const { description, phone, website } = ctx.opts;
  const given = await readFields(
    ctx,
    [...FIELDS, ...Object.keys(NOT_HERE)],
    { profile: "description", phoneNumbers: "phone", websiteUri: "website" },
    () => ({
      ...(website !== undefined && { websiteUri: linkValue(website, "--website") }),
      ...(phone !== undefined && { phoneNumbers: { primaryPhone: phoneValue(phone, "--phone") } }),
      ...(description !== undefined && { profile: { description: textValue(description, "--description", DESCRIPTION_MOST) } }),
    }),
  );
  const elsewhere = Object.keys(given).find((name) => name in NOT_HERE);
  if (elsewhere) throw usage(NOT_HERE[elsewhere]);
  return Object.fromEntries(FIELDS.filter((name) => given[name] !== undefined).map((name) => [name, READERS[name](given[name], `"${name}"`)]));
}

const what = "a profile";
const textsIn = (value: unknown) => listIn(value, what).flatMap((entry) => textIn(entry, what) ?? []);
const placeText = (place: { placeName?: unknown; placeId?: unknown }) => `${textIn(place.placeName, what) ?? "(no name)"} (${textIn(place.placeId, what) ?? "no ID"})`;

/**
 * What changes in a profile. Google overwrites each field that is sent as a whole, so what a field has
 * besides the change is sent as it is now. Only labels are added to the ones there are.
 */
export function planProfile(given: ProfileInput, location: Record<string, unknown>): Planned {
  const changes: Change[] = [];
  const removed: string[] = [];
  const notes: string[] = [];
  const updates: Record<string, unknown> = {};
  const differs = (field: string, now: string | null, next: string | undefined) => {
    if (next === undefined || next === now) return false;
    changes.push({ field, now, next });
    return true;
  };

  const { title, websiteUri, phoneNumbers, profile, storefrontAddress, serviceArea, labels } = given;
  if (differs("Name", textIn(location.title, what), title)) updates.title = title;
  if (differs("Website", textIn(location.websiteUri, what), websiteUri)) updates.websiteUri = websiteUri;

  if (phoneNumbers) {
    const now = objectIn(location.phoneNumbers, what);
    const main = differs("Phone", textIn(now.primaryPhone, what), phoneNumbers.primaryPhone);
    const [had, has] = [textsIn(now.additionalPhones), phoneNumbers.additionalPhones];
    const others = has && differs("Other phones", had.join("\n") || null, has.join("\n"));
    if (has) removed.push(...had.filter((phone) => !has.includes(phone)).map((phone) => `Other phones: ${phone}`));
    if (main || others) {
      updates.phoneNumbers = { ...now, ...phoneNumbers };
      const kept = has ? !phoneNumbers.primaryPhone && now.primaryPhone : had.length;
      if (kept) notes.push("Phone numbers that are not listed here stay as they are.");
    }
  }
  if (profile) {
    const now = objectIn(location.profile, what);
    if (differs("Description", textIn(now.description, what), profile.description)) updates.profile = { ...now, ...profile };
  }
  if (storefrontAddress) {
    if (textIn(objectIn(location.serviceArea, what).businessType, what) === HIDDEN) {
      throw usage(`This business serves customers at their location and has no public address, so none can be set here. ${ELSEWHERE}`);
    }
    const now: Record<string, unknown> = objectIn(location.storefrontAddress, what);
    const next: Record<string, unknown> = { ...now, ...storefrontAddress };
    const [had, has] = [textsIn(now.addressLines), textsIn(next.addressLines)];
    const whole = differs("Address", addressText(now), addressText(next) ?? undefined);
    const lines = differs("Address lines", had.join("\n") || null, has.join("\n") || undefined);
    // One line does not show which part is which, and the same words can be split over the parts in another way.
    const moved = ADDRESS.filter((name) => name !== "addressLines" && textIn(now[name], what) !== textIn(next[name], what));
    for (const name of moved) differs(`Address: ${name}`, textIn(now[name], what), textIn(next[name], what) ?? undefined);
    if (whole || lines || moved.length) {
      updates.storefrontAddress = next;
      // The lines of an address belong together, so new ones take the place of the old. Fewer of them can lose one.
      if (has.length < had.length) removed.push(...had.filter((line) => !has.join("\n").includes(line)).map((line) => `Address: ${line}`));
    }
  }
  if (serviceArea) {
    const now = objectIn(location.serviceArea, what);
    const places = objectIn(now.places, what);
    const infos = listIn(places.placeInfos, what).map((info) => objectIn(info, what));
    if (serviceArea.businessType === HIDDEN && textIn(now.businessType, what) !== HIDDEN) {
      throw usage(`"serviceArea": businessType ${HIDDEN} would take the public address off the profile. ${ELSEWHERE}`);
    }
    const type = differs("Service area type", textIn(now.businessType, what), serviceArea.businessType);
    const wanted = serviceArea.places?.placeInfos;
    const areas = wanted && differs("Service areas", infos.map(placeText).join("\n") || null, wanted.map(placeText).join("\n"));
    // An area is known by its ID, and can be named in more than one way.
    if (wanted) removed.push(...infos.filter((info) => !wanted.some((w) => w.placeId === info.placeId)).map((info) => `Service areas: ${placeText(info)}`));
    if (type || areas) {
      updates.serviceArea = { ...now, ...serviceArea, ...(wanted && { places: { ...places, placeInfos: wanted } }) };
      const kept = Object.keys(now).some((name) => !(name in serviceArea)) || Object.keys(places).some((name) => wanted && name !== "placeInfos");
      if (kept) notes.push("The rest of the service area stays as it is.");
    }
  }
  if (labels) {
    const now = textsIn(location.labels);
    const added = [...new Set(labels)].filter((label) => !now.includes(label));
    if (added.length && differs("Labels", now.join("\n") || null, [...now, ...added].join("\n"))) updates.labels = added;
  }
  return { changes, removed, notes, send: { updates } };
}
