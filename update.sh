#!/bin/bash
# Dashboard Update Utility
# Usage: ./update.sh <task-id> <status> [note]

set -euo pipefail

TASK_ID="${1:-}"
STATUS="${2:-}"
NOTE="${3:-}"
DATA_FILE="${DATA_FILE:-data.json}"
TIMESTAMP="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

if [ -z "$TASK_ID" ] || [ -z "$STATUS" ]; then
    echo "Usage: ./update.sh <task-id> <status> [note]"
    echo "Example: ./update.sh I1.1 ongoing 'Completed login flow'"
    exit 1
fi

# Valid statuses
case "$STATUS" in
    not_started|analyzing|ongoing|done|blocked) ;;
    *)
        echo "Invalid status: $STATUS"
        echo "Valid: not_started analyzing ongoing done blocked"
        exit 1
        ;;
esac

echo "Updating $TASK_ID to $STATUS..."

# Pass all values via process.argv so user input is never interpolated into JS source
node -e '
const fs = require("fs");
const [dataFile, taskId, status, note, timestamp] = process.argv.slice(1);
const data = JSON.parse(fs.readFileSync(dataFile, "utf8"));

if (!data.tasks || !Object.prototype.hasOwnProperty.call(data.tasks, taskId)) {
    console.log(`Task not found: ${taskId}`);
    process.exit(1);
}

const task = data.tasks[taskId];
task.status = status;
if (data.meta) {
    data.meta.lastUpdated = timestamp;
}

if (note) {
    task.activityLog = task.activityLog || [];
    task.activityLog.push({
        date: timestamp,
        note
    });
}

const statusMap = { not_started: 0, analyzing: 25, ongoing: 75, done: 100, blocked: 50 };
task.progress = statusMap[status];

if (status === "done" && task.parent && Object.prototype.hasOwnProperty.call(data.tasks, task.parent)) {
    const parent = data.tasks[task.parent];
    if (parent && Array.isArray(parent.children) && parent.children.length > 0) {
        const doneCount = parent.children.filter((c) => data.tasks[c]?.status === "done").length;
        parent.progress = Math.round((doneCount / parent.children.length) * 100);
    }
}

fs.writeFileSync(dataFile, JSON.stringify(data, null, 2));
console.log(`Updated ${taskId} to ${status}`);
if (note) console.log(`Added note: ${note}`);
' -- "$DATA_FILE" "$TASK_ID" "$STATUS" "$NOTE" "$TIMESTAMP"
