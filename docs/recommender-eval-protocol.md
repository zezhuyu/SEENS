# Recommender Release 1 evaluation protocol

This is a baseline, not a claimed improvement. Freeze the profile and scorer version
at sampling. Sample 12 scored songs per arm (top third, middle third, bottom
third) within each familiarity stratum, targeting 10 top/control comparisons matched by familiarity. Allocate equally across familiarity strata where feasible. Balance
retrieval source and artist spread where the pool permits; report realized counts.
Exclude explicit dislikes, invalid or quarantined identities and duplicate song
versions. Resolve before rating; record failed previews separately. Pending,
unresolved and unsure items do not count toward like/dislike/neutral denominators.

Report per-arm counts, rates and Wilson 95% intervals, top minus control like
rate, higher-ranked pairwise wins, familiar/unheard strata, coverage of judged
likes by the frozen pool, preview availability and repetition in delivered
decisions. Coverage in pool-only sessions is conditional on the pool and cannot
estimate recall of unseen songs. Report total attempted and unresolved previews.
Do not combine these measures into a single score. Fewer than 12 definitive
ratings per arm or 10 distinct completed pairs is insufficient for promotion.

Before promoting a learned model, collect a new held-out chronological sample
with at least 100 definitive ratings per arm, at least 30 per familiarity stratum
per arm, and 50 completed distinct pairs. Require top minus matched control like
rate >= 10 percentage points and the top Wilson lower bound greater than the
control upper bound overall and in the unheard stratum. Require the pairwise
higher-ranked Wilson lower bound > 0.5. Require dislike rate, unavailable share
and repetition rate each no more than 5 percentage points above the frozen
deterministic baseline, and coverage no more than 5 points below it, evaluated
on the same independently judged candidate universe. Insufficient data or
unbalanced familiarity/source blocks promotion. These targets are fixed before
reading any evaluation results.

For chronological evaluation, rebuild the identity-curated profile at each
cutoff with only judgments and feedback strictly preceding it; freeze candidate
availability and features as of that cutoff. Hold future judgments out of
training, tuning, calibration and selection. Store judgment timestamps and
profile versions; never apply evaluation ratings automatically. Explicit seed
calibration is allowed after judging, then subsequent evaluation must use fresh
held-out items. Fresh sessions exclude earlier judged songs and comparison participants. Simulated sessions are demonstration data only.
