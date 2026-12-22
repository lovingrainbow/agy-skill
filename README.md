# agy-skills

Personal Antigravity (`agy`) skills repository.

## Included Skills

- [`beads-dispatch`](./skills/beads-dispatch/SKILL.md): Dispatch a `beads` task ID to an isolated git worktree worker via Antigravity `ConversationService`, run objective verification, record structured failure history in `.agy-runs/<taskId>/fail.md`, and manage retries.

## Usage

### Option 1: Per-Project Opt-In (Recommended)

In any project where you want to enable a skill, create `.agents/skills.json`:

```json
{
  "entries": [
    {
      "path": "~/source/agy-skills/skills",
      "include_only": ["beads-dispatch"]
    }
  ]
}
```

If you do not want to commit `.agents/skills.json` to a shared repo, add `.agents/skills.json` to `.git/info/exclude`.

### Option 2: Global Symlink

```bash
mkdir -p ~/.gemini/config/skills
ln -s ~/source/agy-skills/skills/beads-dispatch ~/.gemini/config/skills/beads-dispatch
```

## Push to GitHub

```bash
cd ~/source/agy-skills
git add .
git commit -m "Add beads-dispatch skill"
git remote add origin <your-github-repo-url>
git push -u origin main
```
