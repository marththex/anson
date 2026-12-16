#!/usr/bin/env bash
# Usage: .agents/approve.sh <task-id> "<conventional commit message>" [paths...]
# With paths, only those plus the bookkeeping files are staged (for parallel tasks).
# Marks the task done in docs/plan.json, records it in batch-status and progress, and commits (signed off).
set -euo pipefail
cd "$(dirname "$0")/.."
id="$1"; msg="$2"; shift 2
node -e '
const fs=require("fs");const id=process.argv[1];
const p=JSON.parse(fs.readFileSync("docs/plan.json","utf8"));
const t=p.tasks.find(t=>t.id===id); if(!t) throw new Error("no task "+id); t.status="done";
fs.writeFileSync("docs/plan.json",JSON.stringify(p,null,2)+"\n");
const b=JSON.parse(fs.readFileSync(".agents/batch-status.json","utf8"));
if(!b.approved.includes(id)) b.approved.push(id);
b.done=b.tasks.every(x=>b.approved.includes(x));
fs.writeFileSync(".agents/batch-status.json",JSON.stringify(b)+"\n");
const done=p.tasks.filter(t=>t.status==="done").length;
const next=p.tasks.find(t=>t.status==="todo");
let s=fs.readFileSync("docs/progress.md","utf8");
s=s.replace(/- Current task: .*/,"- Current task: "+(next?next.id+" — "+next.title:"none"));
s=s.replace(/- Last updated: .*/,"- Last updated: "+new Date().toISOString().slice(0,10)+" (tasks done: "+done+"/"+p.tasks.length+")");
fs.writeFileSync("docs/progress.md",s);
' "$id"
if [ "$#" -gt 0 ]; then
  git add -- "$@" docs/plan.json docs/progress.md docs/decisions.md .agents/batch-status.json .agents/reviews/"$id"-*
else
  git add -A
fi
git commit -s -q -m "$msg" -m "Task: $id"
git log --oneline -1
