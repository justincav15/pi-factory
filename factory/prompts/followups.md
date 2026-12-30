## settle-lead
Agents are waiting on you or have results you have not handled. Answer questions with message, or take them to the user with ask. Then deal with each result before you finish.
{results}

## settle-child
Agents you started are waiting on you or have results you have not handled. Answer questions with message, or pass them up with ask. Then deal with each result and call submit_result.
{results}

## steered
Your lead sent this while you worked:
{messages}
Take it into account, then call submit_result again.

## submit
You stopped without a result. Finish what is left, then call submit_result.

## no-result
No result was submitted. Inspect the trace before relying on this: {text}

## out-of-scope
These changes are outside your scope: {paths}. Revert them, or ask your lead for a wider scope. Then call submit_result again.

## no-answer
No answer from the user. Decide within the original requirements and report the assumption.

## compaction
Older messages were compacted. This is the current state. Use inspect for anything you need in full.
{state}

## resume
Older messages were compacted. Continue this assignment.{agents}

{assignment}
