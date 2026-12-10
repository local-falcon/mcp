# Metrics Interpretation — Deep Guide

This reference provides detailed interpretation guidance for all Local Falcon metrics. Use this when you need to go beyond the quick-reference summaries in SKILL.md.

## ARP (Average Rank Position)

ARP measures ranking quality only where the business appears in search results. It excludes grid points where the business is absent entirely.

**Interpretation in context:** Compare ranking quality with actual top-3 coverage, competitors, keyword relevance, proximity, and the scan area. An average alone cannot show which grid points are close to map-pack visibility or prove that small changes will improve them. Use Local Falcon directional benchmarks, not universal ARP cutoffs. ARP 5-7 with SoLV below 10% often suggests an on-the-bubble pattern; ARP 15+ generally indicates very weak ranking visibility where the business appears. SoLV above 80% with ARP below 3 typically suggests dominance within the scanned area. Interpret these rules of thumb alongside competitors, keyword, market density, business type, and scan configuration.

**When ARP matters most:** ARP is most useful when the business has good geographic coverage (high Found In) but poor positioning. It isolates the ranking quality question from the coverage question.

**When ARP is misleading:** A business with ARP 2.0 but Found In of 3 out of 49 grid points has excellent ranking quality in a tiny area — this is not a good result. Always pair ARP with Found In or ATRP.

## ATRP (Average Total Rank Position)

On maps scans, ATRP averages across ALL grid points, assigning position 21 to any grid point where the business does not appear (maps return 20 results per point, so 21 is one worse than the worst real rank). This makes it the most comprehensive single metric for overall map visibility. On AI scans, ARP and ATRP are pseudo-ranks derived from the order businesses are named in each answer, not map positions.

**Illustrative examples of how ATRP relates to ARP (not thresholds):**
- ARP 4.0, ATRP 5.0: Strong and consistent — good rankings with broad coverage.
- ARP 3.0, ATRP 15.0: Great quality, terrible coverage — ranks well in a small zone but invisible elsewhere. Likely a proximity-limited storefront or a scan radius that extends beyond the business's competitive reach.
- ARP 12.0, ATRP 14.0: Weak but consistent — appears broadly at poor positions. May indicate category or relevance issues rather than proximity issues.

**When ATRP matters most:** ATRP is the best single metric for answering "how visible is this business overall?" Use it as the primary health indicator. Use ARP to drill into quality when ATRP reveals a problem.

## SoLV (Share of Local Voice)

SoLV measures the percentage of active grid points where the business appears in the top 3 positions (the map pack). Maps only — Google Maps and Apple Maps. Points the user switched off (water, farmland, outside the service area) are left out of both the cost and the denominator, so two scans compare only if the same points were active.

**Why top 3 matters:** On Google Maps, the default local pack shows 3 results. Position 4+ requires the user to click "More places." The drop-off in visibility and clicks between position 3 and position 4 is dramatic.

**Interpretation context — SoLV depends heavily on the keyword:** Assess the observed distribution of top-3 coverage among competitors, market density, and scan configuration. Competitive legal keywords and specialist repair queries can have very different visibility patterns; do not assign universal percentage targets to categories.

**Using SoLV with Opportunity SoLV — hypothetical arithmetic examples:**
- If your SoLV is 20% and Max SoLV is 35%, the Opportunity SoLV is 15%. This means the market itself is fragmented — no one dominates. Strategy: incremental improvements across reviews, GBP content, and local citations.
- If your SoLV is 10% and Max SoLV is 70%, the Opportunity SoLV is 60%. A competitor dominates. Strategy: analyze what that competitor has (reviews, proximity, keyword-in-name) and determine which advantages are replicable.

**SoLV movement in trend reports:**
- Declining SoLV with stable ARP: Competitors are improving, not necessarily your business declining. Check competitor reports for new entrants or existing competitors gaining reviews.
- Improving SoLV with stable ARP: Geographic reach is expanding — the business is breaking into top-3 in grid areas where it previously ranked 4-7.
- Declining SoLV with declining ARP: Genuine ranking deterioration. Investigate GBP changes, review velocity drops, or algorithm updates.

## SAIV (Share of AI Voice)

At each grid point the AI's answer names a list of businesses. SAIV is the share of those lists that include this business. A point where the AI named no business at all, or where Google showed no AI Overview, has no list to be on and is left out. AI platforms only.

**Reading it correctly:**
- SAIV can read high while the map shows not-found points, because those points may have had no list. Read Found In and the map alongside SAIV.
- On Google AI Overviews, Google often shows no AI Overview at many points for local searches, so the SAIV denominator can be much smaller than the grid. Say how many points the result rests on when it is small.
- `sources` lists the pages the AI cited. They show which sites shape the answer for this keyword and area, and where competitors are being mentioned.

**Key differences from SoLV:**
- SoLV measures positional ranking on a map grid. SAIV measures whether the business is mentioned at all in an AI response.
- SoLV is proximity-dominant. SAIV is authority-dominant — AI platforms cite businesses based on their presence on authoritative sources, not geographic proximity.
- SoLV is relatively stable scan-to-scan. SAIV can be volatile — the same query can produce different AI responses.

**Improving SAIV:**
SAIV responds to different optimization levers than SoLV:
- Get the business mentioned on authoritative review sites, directories, and publications
- Build structured data (schema markup) on the business website
- Generate mentions in local press and industry publications
- Ensure consistent NAP (name, address, phone) across the web
- GBP optimization helps but is less directly impactful than for maps

## BPS (Buyer Persuasion Score)

BPS measures how persuasively the AI answers recommend, or discourage, the business, on a scale from -10 to +10. It is an AI-platform metric; pair it with SAIV, never with SoLV.

- High SAIV, low BPS: the business is named often but described without conviction, or with caveats. Look at what the answers say about it and which sources they draw on.
- Low SAIV, high BPS: when it is named, it is recommended strongly. The work is getting named more often.
- A missing BPS can mean neutral or not determined; don't read it as negative.

## Competition SoLV, Max SoLV, Opportunity SoLV

These are concepts, not field names. In a maps scan report, `insights.solv_competitors` gives how many competitors hold any top-3 points (active) out of those considered (total), and `insights.osolv` gives the business's SoLV (yours) against the top competitor's (top). Opportunity is top minus yours.

**Competition SoLV** counts unique competitors with ANY top-3 placement in the scan area. It measures market fragmentation, relative to the grid size and the market:
- Few competitors holding the top 3: a handful dominate. Hard to break in, but once established, position is defensible.
- Many competitors each holding some top-3 points: fragmented, often driven by proximity (different businesses rank near their own locations).
- Judge "few" and "many" against the number of grid points and against other keywords in the same market, not a fixed count.

**Max SoLV** is the ceiling. It represents what the best-performing business achieves. If Max SoLV is 35%, it means even the dominant player only holds top-3 in 35% of the grid — this is a fragmented market. If Max SoLV is 85%, one business dominates and the barrier to entry is high.

**Opportunity SoLV** = Max SoLV minus your SoLV. It quantifies realistic growth potential. But interpret with caution: some of that gap may be due to the competitor's proximity advantage or keyword-in-name advantage that cannot be replicated.

## SoLV Distance and Average SoLV Distance

**SoLV Distance** is the geographic distance from the business to individual grid points where it ranks top-3.

**Average SoLV Distance** averages all those distances. It measures how far the business's top-3 rankings extend geographically.

**Interpretation:**
- High Average SoLV Distance with high SoLV: The business dominates a large area. Strong overall position.
- High Average SoLV Distance with low SoLV: The business has isolated pockets of top-3 rankings far from its location, but doesn't dominate nearby. For SABs, assess customer concentrations, service areas, competition, relevance, and proximity before judging this pattern; it is not automatically healthy or problematic.
- Low Average SoLV Distance with high SoLV: The business dominates its immediate area but doesn't extend far. Expected for storefronts with strong proximity signals.
- Central businesses tend to have uniform distance distributions. Peripheral businesses have uneven patterns. This is expected, not a problem.

## Found In

**Found In** counts the grid points where the business appears in results at any position (not just top 3).

**Pairing Found In with ATRP:**
- High Found In + low ATRP: Broad coverage at good positions. Healthy.
- High Found In + high ATRP: Appears everywhere at poor positions (e.g., position 15-20). The business is indexed but not competitive. Focus on ranking quality, not coverage.
- Low Found In + low ATRP: Limited coverage but ranks well where it appears. Proximity-limited. Expected for small-radius scans around storefronts.
- Low Found In + high ATRP: Barely appears, and poorly when it does. Fundamental issues — check GBP verification, categories, and potential listing problems.

## Total Competitors

**Total Competitors** counts unique businesses appearing anywhere in results across all grid points. This is NOT the same as Competition SoLV, which only counts top-3 businesses.

A market might have 50 total competitors but only 5-8 with meaningful SoLV. The other 42 appear in results but never crack the map pack. High total competitors without high Competition SoLV does not mean a difficult market — many may be poorly optimized.

## RVS (Review Volume Score)

RVS is a composite of review velocity and total review count. Both components must be strong for a high score.

**Review velocity** is the average reviews per month over the last 90 days. It measures recent review momentum.

**Common RVS patterns:**
- High velocity + high total: Strong review health. Maintain momentum.
- High velocity + low total: New or recently revived business. Velocity is good but the accumulated base is thin. Keep generating — the total will build.
- Low velocity + high total: Historical authority but stale momentum. This signals declining engagement. Urgent need to restart review generation.
- Low velocity + low total: Weak review profile. Requires a dedicated review generation campaign.

**Benchmarking RVS:** Always compare against direct competitors in the same market, not against abstract standards. A plumber with 45 reviews in a small town may have excellent RVS compared to local competitors, even though a chain restaurant in the same town has 500.

## RQS (Review Quality Score)

RQS combines rating distribution, owner response rate, and review recency into a quality composite.

**Key factors that drive RQS:**
- **Rating:** 4.5+ with substantial volume is ideal. A 5.0 from 3 reviews is less credible than 4.8 from 200 reviews. A single negative review on a 5.0 rating is more damaging to perception than one on a 4.8.
- **Response rate:** Responding to all reviews signals active engagement. Target 100% response rate on recent reviews. Personalized responses outperform generic templates.
- **Recency:** A review profile with no activity in the last 6 months signals decline regardless of total volume or rating. Recent reviews carry disproportionate weight.
- **Local Guide reviews:** Reviews from Google Local Guides may carry additional algorithmic weight.
- **Photo reviews:** Reviews with photos are perceived as more authentic by both algorithms and consumers.

## Guard and GBP Engagement Metrics

These come from Google for profiles connected through Google: in the Guard report, and day by day from `getLocalFalconGbpPerformanceMetrics`. They show customer actions, which rankings alone can't.

**Impressions:** How often the profile was shown. Movement here alongside a SoLV change helps confirm the ranking change is real.

**Directions:** Count of customer requests for driving directions via GBP. Strongest indicator of in-person visit intent. Baseline varies by business type and location — city-center businesses naturally get fewer direction requests because customers already know where they are.

**Calls:** Count of customer clicks on the call button. Indicates high purchase intent and immediate need. Industry-dependent — emergency plumbers get more calls than bookstores.

**Website Clicks:** Count of clicks on the website URL. Indicates research-phase intent before conversion. E-commerce-heavy businesses see more website clicks; service providers see more calls.

**Interpreting engagement trends:** Compare against the business's own historical baseline, not cross-industry benchmarks. For example, a month-over-month drop in calls could reflect seasonal demand; check prior periods and local conditions before attributing it to visibility changes.

## Grid Size and Radius Effects

The scan configuration directly affects metric interpretation:

- **Tight radius (0.5-2 miles) with small grid (3x3, 5x5):** Good for dense urban storefronts. Metrics reflect immediate neighborhood competitiveness. SoLV values tend to be higher because the scan covers the business's natural proximity advantage zone.
- **Wide radius (5-15+ miles) with large grid (9x9+):** Appropriate for SABs and rural businesses. Metrics reflect broader market dynamics. SoLV values tend to be lower because the scan includes grid points far from the business where proximity advantage fades.
- **Comparing scans with different configurations is unreliable.** A SoLV of 60% on a 1-mile, 3x3 scan is not comparable to a SoLV of 20% on a 10-mile, 11x11 scan. Trend analysis requires identical scan settings: keyword, center, grid, radius, platform and active points. Campaigns sometimes change these mid-life, so check before reading a campaign's first runs against its last.
- **Pin spacing.** Spacing between points = 2 x radius / (grid size - 1). A wide radius on a small grid leaves big gaps where rankings change unseen.

**Grid density and granularity:** Larger grids (11x11, 13x13, 15x15) place more grid points in the scan area, providing finer geographic resolution. This can reveal micro-patterns (e.g., a single competitor dominating a 2-block radius) that smaller grids miss. However, the aggregate metrics (ARP, ATRP, SoLV) become more diluted with larger grids because more distant, low-ranking points pull the averages down. Keep this in mind when comparing reports with different grid sizes.

**Center point matters:** The scan center is not necessarily the market's commercial center. For storefronts, center on the business. For SABs, consider customer concentrations and the service area rather than automatically using the office address. A scan centered on a suburban office park will produce different metrics than one centered on the residential neighborhoods 3 miles away, even with the same radius.

## Keyword Competitiveness Effects

The same business will show dramatically different metrics depending on the keyword:

- **Broad, high-intent keywords** ("plumber," "dentist," "restaurant"): Highly competitive. Multiple businesses optimize for these terms. Expect lower SoLV, higher Competition SoLV, and a fragmented distribution of top-3 coverage; assess the actual competitors rather than a universal threshold.
- **Service-specific keywords** ("emergency water heater repair," "pediatric dentist"): Less competitive. Fewer businesses optimize specifically. Expect higher SoLV, lower Competition SoLV, and higher Max SoLV because fewer competitors divide the market.
- **Branded keywords** ("Joe's Plumbing"): The business should dominate its own brand. Unexpected coverage gaps on branded keywords warrant checking for duplicate listings, confusingly similar competitor names, and GBP category relevance, in the context of the scan area.
- **"Near me" variants:** Behave similarly to broad keywords but with stronger proximity weighting. These tend to produce tighter geographic clustering of good rankings around the business location.
- **Long-tail with modifiers** ("24 hour emergency plumber downtown"): Low competition, high intent. Excellent candidates for quick wins. If the business's GBP description and services match these modifiers, ranking improvements can be rapid.

**Multi-keyword interpretation:** A business that ranks poorly for "lawyer" but strongly for "estate planning attorney" is not underperforming — it is appropriately specialized. Recommend targeting specific keywords where the business has category alignment rather than fighting for ultra-competitive generic terms. Scan across 3-5 related keywords to build a complete picture of where the business is competitively positioned.

## Metric Interaction Patterns

Metrics do not exist in isolation. These common combinations reveal specific strategic situations:

- **High SoLV + low Competition SoLV:** The business dominates an uncontested market. Risk: new competitors can enter easily. Opportunity: expand to adjacent keywords while the market is uncrowded.
- **Low SoLV + high Competition SoLV:** A crowded market with many top-3 competitors. Strategy requires differentiation, not just optimization — find what makes this business unique and amplify those signals.
- **High Found In + high ATRP + low SoLV:** The business appears everywhere but at poor positions. It is indexed and geographically visible but lacks the authority signals (reviews, citations, category precision) to break into the top 3.
- **Low Found In + low ARP:** Excellent quality in a small zone. This is either a very tight scan radius around a strong storefront, or a business that ranks well only in its immediate proximity. Consider expanding the scan radius to see how far the rankings extend.
- **Declining SoLV + improving ARP:** Counterintuitive — the business is losing top-3 positions but ranking better where it still appears. This usually means a strong competitor entered and pushed the business to position 4 in some grid areas, but the business held or improved in its remaining top-3 zones.
- **High Opportunity SoLV + low ATRP:** Significant room to grow AND currently invisible. This is the highest-priority optimization target — there is both headroom and need.
- **High RVS + low RQS:** Getting many reviews but managing them poorly. Focus on response rate and quality of responses before generating more volume.
- **Low RVS + high RQS:** Well-managed but insufficient volume. The foundation is good — invest in review generation campaigns.
