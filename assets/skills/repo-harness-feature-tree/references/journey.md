# Run a user journey

A journey run asks if a person reaches the result of one user need. A run on
paper, before the code exists, checks the design. It proves nothing about the
software. A run in the real application is acceptance. Get the approval of the
owner before a run on the owner's computer.

## Three roles, each in a new session

| Role | Gets | Never gets |
|---|---|---|
| User | Who they are, their goal, the current screen | The tree, scenarios, steps, code, issues |
| Application | On paper: the scenarios. It answers "not defined" when they do not say. In a real run it is the software. | The goal of the user |
| Judge | The record of the run and the scenarios | The explanation of the coding agent |

## Isolation of a real run

- An empty workspace, and no read access outside it. A usual sandbox stops
  writes and still permits most reads, so limit the reads too.
- No project memory, no rule files, no earlier conversation.
- Access to the application only, and none to GitHub.
- After the run, look in the tool record for reads outside these limits.

## Rules

1. The user stops when they cannot go on, as a real person does. This is a
   valid result.
2. Record the step and the reason.
3. Nobody gives a hint, and nobody adds a rule during the run.
4. Correct the design or the code, then start again with new sessions.
5. Write the result by stable step and feature ID, exact scenario/behavior revision and tested build (when real application) in its own file or in the
   issue: passed, failed, not reached or not defined. Never write it in the tree.
