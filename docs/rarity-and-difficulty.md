# Rarity and difficulty

There are three separate measures. They are never mixed:

| Measure | Of | Source | Used for |
|---|---|---|---|
| Estimated rarity | each answer | data indicators, scaled by rank (`est`) | scoring until a question has enough players |
| Player-based rarity | each answer | distinct players who gave it | scoring once there's enough data |
| Difficulty | each question | editorial rules; observed success rate for review | the difficulty filter and the daily mix |

No AI output feeds any of them. An estimate is always labelled `estimated` (`basis`), and only real play counts are labelled `observed`.

## A. Estimated rarity

The ETL gives every answer a familiarity signal from data, then scales it by rank within the question to `est` 5–95 (`assign_est`). Each question records the indicators it used in `estBasis`:

| Brief indicator | How it is covered | `estBasis` examples |
|---|---|---|
| Entity popularity | Wikidata sitelinks: the number of Wikipedia language editions with an article | `wikidata-sitelinks` (most families) |
| Knowledge-base coverage | Sitelinks also measure this; chains are measured by the number of locations in open data | `open-locations+wikidata-brand` |
| External frequency indicators | Scheduled trips, routes or lines served, a station's transfer status, an artist's works count | `scheduled-trips`, `wikidata-sitelinks+routes-served`, `+lines-served`, `+transfer-boost`, `+works-count` |
| Geographic specificity | Park area; a street's length in segments; heritage designation level (national > provincial > municipal) | `park-area+wikidata-sitelinks`, `geobase-segment-count`, `wikidata-sitelinks+designation-level` |
| Actual player frequency | Not an estimate: see B | — |

**Not used yet:**
- **Wikipedia pageviews:** not ingested; it would be a new data source.
- **Cross-source coverage** (how many sources know an entity, from step 5 linking): too sparse today, with 342 links for about 21,000 answers, so it would add noise rather than information.

Both can be added as signals in the ETL later. Every change to `est` changes live estimated scores, so it is a content change that goes through review. Approvals in `decisions.json` are pinned to a hash that excludes `est`, so they survive it.

## B. Player-based rarity

The game scores with `observed-v1` (`scoring.ts`, unchanged since Phase L):
- **Not enough data:** while a question has fewer than 30 distinct correct-answer players, the score is exactly the estimate (`basis: "estimated"`).
- **Enough data:** `share_a = (players_a + 20·estShare_a) / (n + 20)`, then `score = 100 − 90·share_a / max share`. The 20 pseudo-players of the estimate keep one player from moving a score much.
- **Frozen dailies:** each daily is scored from a snapshot frozen at creation, so everyone in a daily is scored alike.

Step 9 adds the statistics (`answerRarityStats`, `loadPlayCounts`, for the admin in step 10):

| Statistic | Definition |
|---|---|
| `players` | Distinct players who gave the answer |
| `discoveryRate` | `players` ÷ players who tried the question (the raw percentage of players discovering it) |
| `frequency` | `players` ÷ players who found any answer. This is the **difficulty-adjusted** rate: a hard question with few correct players doesn't make all its answers look rare. The score uses this one. |
| `estimatedScore` / `liveScore` / `basis` | The estimate alone, what the game scores now, and which of the two that is |

## Difficulty

**Levels.** Three levels (easy, medium, hard), by owner decision on 2026-11-30, instead of the brief's five: five would split a 345-question bank too thinly for per-difficulty play. The settings are in `src/lib/game/difficulty.ts` (`DIFFICULTY_CONFIG`, checked by `checkDifficultyConfig`):
- **`mix`:** the target share of each level in a game. 40/40/20 gives 3 easy, 3 medium and 1 hard out of 7.
- **`observed.minPlayers`** (30), **`easyAtLeast`** (0.7), **`hardBelow`** (0.4): the thresholds for observed difficulty.

**Editorial difficulty** describes the knowledge a question asks for. It comes from family rules (`etl/montreallion_etl/difficulty.py`), from the engine's estimate for generated questions (`estimate_difficulty`: answer count and familiarity), or is set by hand. The game's filter and mix use it.

**Observed difficulty** is the share of distinct players who found an accepted answer. It is computed only once a question has 30 players, and is `null` before that, never guessed.
- **Disagreements are reported, not applied.** `npm run db:stats` lists questions where observed difficulty differs from the editorial level (aggregates only), and the admin screen will show them in step 10. The editor decides whether to change the level.
