#!/usr/bin/env bash
# Usage: .agents/approve.sh <task-id>[,<task-id>...] "<conventional commit message>" [paths...]
# Several comma-separated ids close several tasks in one commit (tasks that share files).
# With paths, only those plus the bookkeeping files are staged (for parallel tasks).
# Marks the tasks done in docs/plan.json, records them in batch-status and progress, and commits (signed off).
set -euo pipefail
cd "$(dirname "$0")/.."
ids="$1"; msg="$2"; shift 2
node -e '
const fs=require("fs");const ids=process.argv[1].split(",");
const p=JSON.parse(fs.readFileSync("docs/plan.json","utf8"));
const b=JSON.parse(fs.readFileSync(".agents/batch-status.json","utf8"));
for(const id of ids){
  const t=p.tasks.find(t=>t.id===id); if(!t) throw new Error("no task "+id); t.status="done";
  if(!b.approved.includes(id)) b.approved.push(id);
}
fs.writeFileSync("docs/plan.json",JSON.stringify(p,null,2)+"\n");
b.done=b.tasks.every(x=>b.approved.includes(x));
fs.writeFileSync(".agents/batch-status.json",JSON.stringify(b)+"\n");
const done=p.tasks.filter(t=>t.status==="done").length;
const next=p.tasks.find(t=>t.status==="todo");
let s=fs.readFileSync("docs/progress.md","utf8");
s=s.replace(/- Current task: .*/,"- Current task: "+(next?next.id+" — "+next.title:"none"));
s=s.replace(/- Last updated: .*/,"- Last updated: "+new Date().toISOString().slice(0,10)+" (tasks done: "+done+"/"+p.tasks.length+")");
fs.writeFileSync("docs/progress.md",s);
' "$ids"
IFS=',' read -r -a idlist <<< "$ids"
if [ "$#" -gt 0 ]; then
  reviews=()
  for id in "${idlist[@]}"; do
    for f in .agents/reviews/"$id"-*; do [ -e "$f" ] && reviews+=("$f"); done
  done
  git add -- "$@" docs/plan.json docs/progress.md docs/decisions.md .agents/batch-status.json "${reviews[@]}"
else
  git add -A
fi
git commit -s -q -m "$msg" -m "Task: ${ids//,/, }"
git log --oneline -1
