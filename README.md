# RUBRIC Focus

Local daily-focus app: plan files in markdown, timed work blocks, a task timer, per-block bar charts and **Weekly KPIs** (a weekly goal plus KPIs you tag tasks with). No dependencies, runs on localhost only.

## Run
```
node server.js
```
Open http://127.0.0.1:50021/history (all days) or /dash (today).

## Config
- `FOCUS_ROOT` - folder where the daily plan `.md` files live (default `./plans`, e.g. an Obsidian folder).
- `FOCUS_PORT` - default 50021.
- `schedule.json` - your day blocks and times. Edit to match your routine.

## Weekly KPIs
On the history page, open **Weekly KPIs**: set a goal, add KPIs with a weekly target. When adding or editing a task, pick a KPI from the dropdown. The task is saved with a `[KPI: name]` tag, and ticking it fills that KPI's bar.

State (timers, KPI setup) is kept in `state.json`, which is git-ignored.
