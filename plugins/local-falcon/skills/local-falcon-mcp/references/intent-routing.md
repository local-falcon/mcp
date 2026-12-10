# Intent Routing

A request that looks like one scenario often hides several. This reference lists the requests that come up most, the different things each can mean, the signals that tell them apart, and the tool path for each. It applies the four questions from SKILL.md: look or change, which business, which surface, which time.

## How to use it

- **Read the signals first.** Words like "now", "run", "new" or "fresh" ask for new data; "lately", "since", "over time" ask for a comparison; a city or address points to one location; a platform name narrows the surface.
- **Use the account to resolve ambiguity before asking.** One saved location means "my business" is that location. A single matching scan means "my rankings" is that keyword. Only ask when the account can't settle it.
- **Ask in one line, with options.** "Do you want the latest results we already have from Dec 2, or a new scan (49 credits)?" beats an open "what do you mean?".
- **Cheap reads can be assumed; spending and public changes can't.** If the wrong guess only costs a free read, take the likely meaning and say what you assumed. If it spends credits or changes a live profile, confirm.
- **Intent can shift mid-conversation.** "Show me my reviews" followed by "these need answers" turns a read into a reply task. Re-check the four questions when it does.

## Who is asking

The same request means different things from different users. Look at the account (number of locations, groups, campaigns) before assuming.

| User | Signals | What changes |
|---|---|---|
| Single business owner | 1 to 3 saved locations | "My business" is unambiguous. Plain language, concrete next steps. |
| Agency | Many unrelated locations, location groups, campaigns per client | "My client" or a business name identifies the location; never assume the first match. Output should be ready to forward to their client. Bulk actions need extra care: one mistake repeats across clients. |
| Multi-location brand or franchise | Many locations sharing a name, store codes, groups by region | Identify the location by address or store code. Compare locations on the same settings. Brand-wide vs one-location problems need different fixes. |
| Developer or integrator | Asks about parameters, fields, automation | Answer precisely from the tool schemas; don't run paid actions as "tests" without saying so. |

## Rankings and visibility

### "How am I ranking?" / "Check my rankings" / "How are we doing?"

| Possible intent | Signals | Path |
|---|---|---|
| Latest snapshot for a keyword they track | A keyword named, or only one tracked | `listLocalFalconScanReports` → `getLocalFalconReport` on the newest. State its date. |
| Across all keywords or locations | "overall", "all my locations", "my clients", agency account | `listLocalFalconCampaignReports` (its list items carry movement fields), location or keyword reports, `listLocalFalconLocationGroups` for a region or brand |
| Whether things are improving | "lately", "since", "after we changed" | Trend report or campaign runs, comparing only identical settings |
| A fresh measurement | "now", "today", "run", "new", or the newest data is old for the question | Offer a scan with settings and cost (SKILL.md workflow 4) |
| AI visibility | "ChatGPT", "AI", "Gemini", "AI Overviews", "show up when people ask AI" | AI-platform reports; SAIV and BPS, not SoLV |
| One spot | "at my office", an address, "downtown" | Read the existing report's grid near that spot. Some clients also offer single-point On-Demand checks that are billed separately; prefer saved data and scans. |

Default when unclear: the latest existing data, with its date, and an offer to refresh.

### "Run a scan" / "Scan [keyword]"

| Possible intent | Signals | Path |
|---|---|---|
| First look at a new keyword | Keyword never scanned for this location | Set up deliberately (SKILL.md "Scan setup"), state cost, run |
| A new point on an existing trend | Keyword scanned before, "again", "update" | Copy the earlier scan's exact center, grid, radius and platform, or it won't trend |
| Run an existing campaign now | "run my campaign", campaign named | `runLocalFalconCampaign`, not separate scans |
| Ongoing tracking | "every week", "keep an eye on", "track" | A campaign (workflow 5), not repeated manual scans |
| See how a competitor ranks | Competitor named | Usually already in the competitor report or the scan's places for that keyword; check before spending |
| Many locations at once | "all my locations", a group | Campaign, or confirm the multiplied cost of separate scans |
| AI visibility check | A platform or "AI" named | Each platform is its own scan and cost; confirm which ones |

### "Why did my rankings drop?" / "What happened?"

Work through the causes in this order, because the early ones are common and cheap to rule out:

1. **Not comparable.** Different keyword, center, grid, radius or platform between the two runs. Check settings before anything else.
2. **One odd run.** The business absent everywhere in one run while the runs around it are normal. Verify before concluding.
3. **Profile problem.** `getLocalFalconGbpVerificationStatus` (suspension or lost verification), `getLocalFalconGbpProfile` (status, categories, hours), `getLocalFalconGbpGoogleUpdates` and the Guard report (edits by Google or others).
4. **Competitors moved.** Compare competitor reports across the two dates: new entrants, competitors gaining reviews.
5. **Platform volatility (AI).** AI answers vary between runs. Look for a pattern across several runs before calling a change.
6. **Market-wide shift.** Other keywords and locations moving the same way at the same time points away from the business itself.

Say which causes you checked and which you couldn't.

### "Why am I not showing up in ChatGPT?" / "Why doesn't AI recommend us?"

1. **Is there data?** Look for AI-platform scans for this keyword and area. Without them, explain what an AI scan would show and offer one.
2. **Named at all, or named weakly?** Low SAIV means the AI rarely names the business; a low BPS with decent SAIV means it is named but not recommended with conviction.
3. **Who gets named instead, and why?** Compare the businesses named and the `sources` the AI cited. The sites cited for competitors are where the business is missing or weak.
4. **Is the business's own information clear?** Profile accuracy, website clarity about services and area, consistent details across the listings that show up in the sources.
5. **One result or a pattern?** AI answers vary run to run; look across several runs or keywords before concluding.

### "Who are my competitors?"

| Possible intent | Path |
|---|---|
| Who holds the map pack for a keyword | Competitor report or scan `places`, ranked by SoLV |
| Who AI recommends instead | AI scan `places` and `sources` |
| Who is beating them in a specific area | Grid points in that area of the scan |
| How their reviews compare | Competitor report reviews and rating, or a Reviews Analysis report |
| Find businesses like X they haven't scanned | `searchForLocalFalconBusinessLocation` (2 existing credits); confirm first |

### "Give me an AI analysis of this report" / "Analyze this scan"

| Possible intent | Path |
|---|---|
| Your reading of the data | Read the report and interpret it (free) |
| The AI Analysis that came with the scan | `ai_analysis` in the report, if the scan was run with it |
| Local Falcon's AI Analysis on a scan that didn't have it | These tools can't add it to a finished scan. The user can add it in the Local Falcon app within 48 hours of the scan if it is available on their account. Don't re-run the scan just for this |

### "Is my score good?" / "What does SoLV mean?"

Usually education: answer without tool calls. If they mean their own number, read it and interpret it against the competitors in the same scan, never against a universal benchmark.

## Google Business Profile

Before any of these, confirm the location is connected (`listAllLocalFalconLocations` with `gbpLinked: true`). Details in `gbp-management.md`.

### "Check my profile" / "Audit my GBP"

| Possible intent | Path |
|---|---|
| Completeness and optimization | Profile, services, attributes, media, posts; propose improvements, change nothing |
| Health ("am I suspended?", "why did I disappear?") | Verification status first, then profile status |
| What changed and who changed it | `getLocalFalconGbpGoogleUpdates` and the Guard report |
| Results ("calls", "views", "is it working") | `getLocalFalconGbpPerformanceMetrics` |
| Review standing | `listLocalFalconGbpReviews` (unanswered, low ratings) |

Default: a read-only audit across these, with proposed changes for approval.

### "Reply to my reviews" / "Handle my reviews"

| Possible intent | Signals | Path |
|---|---|---|
| Draft replies to review | "draft", "suggest", "help me reply", or no clear go-ahead | Draft, show reviewer, rating, excerpt and reply side by side; post on approval |
| Post replies now | "post them", "go ahead", "reply to all of them" | Show the exact wording of each reply, then post what they approve |
| Only some reviews | "the negative ones", "this week's", a name | Filter by rating, date or reviewer |
| Rewrite existing replies | "fix my replies", "my old responses are bad" | Replying again replaces the existing owner reply; confirm that's wanted |
| Understand sentiment | "what are people saying" | Read and summarize; Reviews Analysis report if one exists |

### "Update my hours" / "We're closed"

This is the highest-risk ambiguity on the profile, because one of the meanings is effectively permanent.

| What they likely mean | Signals | Path |
|---|---|---|
| Closed on specific dates | A holiday, "this Friday", "for Christmas", "next week" | Special hours for those dates; regular hours stay |
| New weekly schedule | "we now open at 8", "new hours" | Read current hours and change only the days they named. Each day you send replaces that day's periods, so keep split shifts intact |
| Closed for a while | "renovation", "temporarily", "until further notice" | Status CLOSED_TEMPORARILY. For a closure of a few days, offer special hours instead. Confirm either way |
| Closed for good | "closed permanently", "out of business", "shut down for good" | Status CLOSED_PERMANENTLY, only on those explicit words, after stating it is effectively irreversible on Google |
| Moving | "we moved", "new address" | Not a closure: an address update. Warn that an address change can send the profile back through Google's verification, and confirm the new address exactly |

"We're closed" alone means ask which, offering these options.

### "Post on my profile"

| Possible intent | Path |
|---|---|
| One post now | Draft, confirm, create |
| A series ("a month of posts") | Ask for the dates and topics, draft all, confirm, create each. The API publishes immediately; it can't schedule. |
| An event or offer | Needs dates (YYYY-MM-DD) and, for offers, terms; ask for what's missing |
| Edit an existing post | Updating media replaces all of the post's media |

### "Change my category" / "Add services" / "Update my description"

Read the current values first. Categories work as a set (primary plus additional). If a change is refused and the tool needs the field written wholesale (`replace`), that means the whole category list will be overwritten: show the user the complete resulting list, including anything that will be removed, and get their yes before sending it again. Services can be added, removed, or the whole list replaced; to change an existing service, send the complete list with the change as a replace, after showing the user the full resulting list. Business facts (prices, services, hours, descriptions) come from the user, the profile, or the business's website, never invented.

## Account, setup and monitoring

### "Add my location" / "Add this business"

| Possible intent | Path |
|---|---|
| Save it to Local Falcon so it can be scanned | `saveLocalFalconBusinessLocationToAccount` (after finding it; the search costs 2 existing credits) |
| Protect it with Falcon Guard | `addLocationsToFalconGuard` (uses a Guard seat) |
| Manage its profile through these tools | The Google account that manages the profile has to be connected first, and these tools can't connect it. When a GBP tool says a location isn't connected, tell the user the fix its message names |
| Create a new Google listing | Not possible through these tools; the owner creates it with Google |

### "Monitor" / "Keep an eye on" / "Track"

| Possible intent | Path |
|---|---|
| Rankings over time | A campaign |
| AI visibility over time | A campaign with AI platforms |
| Changes to the profile | Falcon Guard |
| New reviews | Periodic `listLocalFalconGbpReviews` with unanswered; there is no review alert tool here |

### "Change my campaign" / "Add a keyword" / "Track AI too"

| Possible intent | Path |
|---|---|
| Add or remove a keyword or location | `updateLocalFalconCampaign`; state the new per-run cost |
| Add AI platforms | Platforms are set per location; each added platform multiplies the cost of every run |
| Change grid or radius | Possible, but earlier runs stop being comparable; say so and confirm |
| Change the center point | Not available through these tools; it's changed in the app |
| Change schedule or notifications | Update settings; no cost change unless frequency rises |

A campaign can't be edited while it is running.

### "Undo that" / "Remove this bad review" / "Add this photo"

- **Undo**: there is no undo. Write the previous value back if you have it from an earlier read or the Guard history; say plainly when you don't. Deleted posts and photos can't be restored.
- **Remove a review**: owners can't delete customer reviews. They can flag one that breaks Google's policies (in Google Maps or the Business Profile) and post a calm public reply, which you can draft.
- **Add a photo**: the file has to be at a public URL. A photo attached in chat can't be sent directly; ask for a link or suggest uploading in the app.

### "Stop" / "Pause" / "Cancel" / "Remove"

First work out which thing they mean: a campaign, Falcon Guard, or an auto-scan for that location. If more than one exists and the words don't settle it, ask.

| Target | Reversible option | Final option |
|---|---|---|
| A campaign | `pauseLocalFalconCampaign` | Removing a campaign isn't available here |
| A campaign stopped for low credits | `reactivateLocalFalconCampaign` once credits exist; like resuming, it restarts scheduled spending | |
| Falcon Guard | `pauseFalconGuardProtection` keeps history and frees the seat while paused | `removeFalconGuardProtection` ends monitoring and its history |
| An individually scheduled auto-scan | Not changeable here; it is managed in the app (`listLocalFalconAutoScans` shows them) | |
| A scan | Deleting scans isn't available here | |
| The subscription | Not handled through these tools; point to https://www.localfalcon.com/pricing for plan information | |

Prefer the reversible option and say what the final one would lose.

### "Send me a report" / "Share this with my client"

| Possible intent | Path |
|---|---|
| A link to open or forward | `public_url` from the report. Agencies that send white-label reports may prefer to share from the Local Falcon app |
| A file | `pdf` from the report |
| Regular emailed results | A campaign with notifications to the recipients they name |
| A written summary | Write it ready to forward: findings, actions, no tool names or IDs |

### "How many credits do I have?" / "Where did my credits go?"

Balance: `viewLocalFalconAccountInformation`. Where they went: recent scans, active campaigns and `listLocalFalconAutoScans`, explained by the cost rule (points x keywords x platforms, plus AI Analysis, repeated by campaign frequency).

## Interpreting results

### "Is this good?"

Compare against the competitors in the same scan, the keyword, the market, and the grid, never a universal benchmark.

### "Why do two numbers disagree?"

- **SAIV high but the map shows red points**: SAIV leaves out points where the AI named nobody (or Google showed no AI Overview).
- **ARP good, ATRP poor**: ranks well where it appears, but appears in few places.
- **Campaign average differs from a single scan**: the campaign averages several scans, which may include branded keywords or other platforms.
