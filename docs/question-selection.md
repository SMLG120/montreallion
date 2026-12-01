# Question selection

How a game's questions are chosen (`src/lib/game/daily.ts`, `engine.ts`).

## Rules for every game (`pickQuestions`)

- **Order.** Questions are drawn in weighted random order. Each question's weight is its category weight times a per-question weight.
- **Balance.** A game takes one question per category before any category repeats, and follows the difficulty mix (`DIFFICULTY_CONFIG.mix`: 3 easy, 3 medium, 1 hard out of 7).
- **No near-duplicates.** Two questions whose answer sets overlap 60% or more never appear in the same game.
- **Relaxing.** Each rule is relaxed in turn (difficulty, then category, then similarity) only when the pool can't satisfy it.

## Daily (same for everyone)

- **Created once per day.** The daily is created by the first player of the day and stored, so every player gets the same questions and the same frozen scores.
- **Freshness.** The questions of the previous 14 dailies (`DAILY_FRESH_DAYS`) are left out while at least 6 games' worth of other questions remain. A question doesn't come back within two weeks.
- **Exploration.** Questions with too few players for observed rarity weigh 1.5 instead of 1, so new questions get played and measured.

## Unlimited (per player)

- **History.** The player's last 40 sessions, dailies included, are read (`RECENT_SESSIONS`).
- **Exclusion.** The most recently seen questions are left out, but never so many that fewer than 4 games' worth of candidates remain (`freshness`). Category and difficulty balance always have room.
- **Weights.** Older seen questions stay possible at weight 0.35 (`SEEN_WEIGHT`). Never-seen questions weigh 1, and under-played ones 1.5.
- **Filters.** The category and difficulty filters work as before. With a small filtered pool, repeats come back only once the pool is used up.
- **Result.** With 345 approved questions, a player sees no repeat for about 40 games: the 40-session history (280 questions) is the limit.

## Unchanged

- Scoring, frozen daily scores, cooldowns and timers.
- Accounts, avatars, the question screen and the layout.
- Party mode, which still uses its own room settings with the same balancing rules.
