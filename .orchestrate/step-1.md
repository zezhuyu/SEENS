Implement "Step 1" of /Volumes/sambigdisk1/code/SEENS/seens-radio/.orchestrate/PLAN.md in repo /Volumes/sambigdisk1/code/SEENS/seens-radio. Read PLAN.md first (the Facts section too). Do only Step 1. Do not commit; do not touch unrelated modified files. Report: files changed, skill JSON schema you found, real-run evidence, decisions.

## Fix list (attempt 2, controller review: CHANGES_REQUESTED)
Attempt 1 only wrote music/skill-align.js; it admitted it did NOT inspect the skill's real output schema, add tests, or run a real alignment. Do ALL of these now:
1. Run the real skill once on a cached audio (smallest file in ~/Library/Application Support/seens-radio/youtube-audio/, python ~/miniconda3/bin/python, align.py --lyrics file with a few real lyric lines, and transcribe.py for the ASR path, output to a temp dir under /private/tmp/claude-501/s/665948969766/scratchpad/) and READ the canonical JSON it writes. Make the converter match the REAL schema (not an assumed one). Paste the schema keys in your report.
2. Add tests/skill-align.test.js: converter fixture from the real schema (monotonic, positive spans, words {from,to,start,end} offsets correct for Chinese and for spaced English), invalid spans dropped, injectable spawn so queue/timeouts/cleanup/missing-skill behaviour are tested without Python.
3. Real run through alignWithSkill/transcribeWithSkill end to end on that audio; show lines count and first 3 words with times.
4. Run `node --test tests/*.test.js` (the directory form fails in this repo) and report pass counts.
Do not touch recording-match files (already fixed by a separate run).
