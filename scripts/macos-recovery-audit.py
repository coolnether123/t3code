#!/usr/bin/env python3
"""Count infrastructure cancellations without resuming runs or reading conversation text."""
import argparse
from collections import Counter
import datetime as dt
import json
from pathlib import Path
import sqlite3


def instant(value):
    parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        raise ValueError('Use an explicit UTC offset')
    return parsed.astimezone(dt.timezone.utc)


def audit(path, start, end):
    first, last = instant(start), instant(end)
    if last <= first:
        raise ValueError('End must follow start')
    path = Path(path).resolve(strict=True)
    with sqlite3.connect(path.as_uri() + '?mode=ro', uri=True) as db:
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        runs = [json.loads(row[0]) for row in db.execute('SELECT payload_json FROM orchestration_v2_projection_runs')]
        stops = {item['runId'] for row in db.execute('SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE json_extract(payload_json,\'$.type\')=\'run_interrupt_request\'') for item in [json.loads(row[0])] if item.get('runId')}
        cancelled = {}
        for occurred, raw in db.execute("SELECT occurred_at,payload_json FROM orchestration_events WHERE event_type='run.updated' AND command_id LIKE 'command:runtime-reconcile:%' AND json_extract(payload_json,'$.status')='cancelled'"):
            if first <= instant(occurred) < last:
                run = json.loads(raw)
                cancelled[run['id']] = run
    counts, continuation_states = Counter(), Counter()
    unresolved = []
    seconds = 0.0
    for source in cancelled.values():
        if source.get('startedAt') and source.get('completedAt'):
            seconds += max(0, (instant(source['completedAt']) - instant(source['startedAt'])).total_seconds())
        successors = [run for run in runs if run.get('threadId') == source['threadId'] and run.get('restartContinuationOfRunId') == source['id']]
        if source['id'] in stops:
            counts['explicit_stop'] += 1
        elif successors:
            counts['linked_restart'] += 1
            continuation_states.update(run['status'] for run in successors)
        elif any(run['threadId'] == source['threadId'] and run['ordinal'] > source['ordinal'] for run in runs):
            counts['later_run_unattributed'] += 1
        else:
            counts['no_later_run'] += 1
            unresolved.append(source['id'])
    return dict(windowStart=first.isoformat(), windowEnd=last.isoformat(),
                observedAt=dt.datetime.now(dt.timezone.utc).isoformat(),
                infrastructureCancellations=len(cancelled), cancelledRunHours=round(seconds / 3600, 3),
                classificationCounts=dict(counts), continuationStatusCounts=dict(continuation_states),
                unresolvedRunIds=sorted(unresolved),
                limitations='Cancellation is not proof of lost work. Later runs without a restart link are not attributed as automatic recovery. Explicit stops remain stopped. No run is resumed by this audit.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--database', type=Path, required=True)
    parser.add_argument('--start', required=True)
    parser.add_argument('--end', required=True)
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    result = audit(args.database, args.start, args.end)
    if args.out:
        with args.out.open('x') as stream:
            json.dump(result, stream, indent=2)
            stream.write('\n')
    print(json.dumps(result))


if __name__ == '__main__':
    main()
