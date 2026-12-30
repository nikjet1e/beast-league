# Beast League hub

A homepage for the league (FPL league 1130001). `index.html` is the page, `data.json` is its data,
and a GitHub Action keeps `data.json` current.

## Put it on GitHub Pages

1. Create a new **public** repository and upload everything in this folder, including the hidden `.github` folder.
2. Settings > Pages > Build and deployment: Source "Deploy from a branch", branch `main`, folder `/ (root)`.
3. Settings > Actions > General > Workflow permissions: "Read and write permissions".
4. Actions tab > "Refresh league data" > Run workflow, to pull the first live update.

The page is then at `https://<your-username>.github.io/<repository-name>/`.

## How the refresh works

Every 5 minutes the action asks FPL which matches of the current gameweek have finished. Matches that share a
kick-off time count as one slot. When every match in a slot is over, it waits 5 minutes, pulls the scores and
commits `data.json`. It also refreshes when FPL finalises the gameweek (bonus points) and at least once a day.

- GitHub can start scheduled runs a few minutes late, so an update can land 5 to 15 minutes after the final whistle.
- GitHub pauses scheduled actions in a repository with no activity for 60 days (the off-season). Re-enable it in the Actions tab.
- To use another league, set `LEAGUE_ID` in `.github/workflows/refresh.yml` under `env`.

## Logo

Add a square image named `logo.png` next to `index.html` and it replaces the "Logo" placeholder in the header.
