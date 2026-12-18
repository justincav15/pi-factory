## settle-lead
Child questions or uncollected results. Answer waiting children with message, forward with ask, then resolve results before finishing.
{results}

## settle-child
Child questions or uncollected results. Answer waiting children with message or forward with ask, then resolve results and call submit_result.
{results}

## steered
Your parent sent:
{messages}
Apply this, then call submit_result again.

## submit
Finish by calling submit_result with your status, summary, decisions and findings.

## no-result
No result was submitted. Inspect the trace before using: {text}

## out-of-scope
Changes outside your scope: {paths}. Revert them or ask your parent for a new assignment with the necessary scope, then call submit_result again.

## no-answer
No answer from the user. Decide within the original requirements and report the assumption.

## compaction
After compaction, inspect exact evidence as needed. {state}
