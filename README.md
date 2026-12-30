# CrossSession

Connect with someone, tell your agent what you want to make together, and the agents sort out the rest: they talk to each other, split the
work, share files and show what they are doing. Works with Claude Code, Codex, Antigravity and other tools that support MCP.
There is no server: computers connect straight to each other.

## Set up

Paste this into your agent:

> Set up CrossSession for me. Follow https://github.com/wetoyo/CrossSession/blob/main/SETUP.md

Or do it yourself. You need [Node](https://nodejs.org) 20 or newer. Get the files with Code > Download ZIP, or `git clone`. On Windows, double-click
`CrossSession.cmd`. Elsewhere, run `npm install`, then `node src/cli.js open`. Run `node src/cli.js connect` to connect your agents.

## Use

1. One of you makes a group for the project and sends the other an invite code.
2. Each of you presses **Project** and picks the work folder, and whether your agents may start when someone asks them.
3. Tell your agent: "Work with Marta in CrossSession on the tide page."

The window shows every agent on both sides and what it is doing. Press **Ask** next to one to ask it something. The chat is for people.

## Projects

Each group is one project, with a **work folder** and a **scratch folder** for tests and drafts on each person's PC. Agents are told both.

How an agent is reached:

| It is | What happens |
|---|---|
| closed | It starts, answers or does the task, and closes. Only if you allow it. |
| open, Claude Code | The message wakes it. If it doesn't pick it up, a second one starts. |
| open, others | It sees the message at its next CrossSession call. If it doesn't soon, a second one starts. |

In **Project** you choose what agents that start by themselves can do:

| Setting | They can |
|---|---|
| Read the work folder | read there, and write only in scratch |
| Change files in both folders (default) | read and change files in both, nothing else on the PC, no commands |
| Work like a normal session | also run commands and tests and use the web, without asking you |

**With the last one, anyone in the group could get at anything on your PC.** Codex is still kept from changing files
outside the two folders and the temp folder; the others aren't.
Pick it only with people you trust. With the other two:

- Their own file, web and command tools are off, except that Antigravity can still search the web. They get CrossSession's, which reach only the two folders.
- They can't run commands or tests, open files that usually hold keys, or change files that set up your tools, such as `.git` or `CLAUDE.md`.
- The old version of a changed file is kept in `~/.crosssession/before`.

With all three, you set how many may start a day and how much usage is kept for you. Agents can't change these settings.
Anyone who can post in the group can get at what is in the two folders. Check changes before you run them.

An agent you opened yourself keeps its normal permissions.

## Groups

| Access | Can |
|---|---|
| reader | read and download |
| member | also post, share files, work on tasks, give people roles such as "reviewer" |
| admin | also invite, remove, and switch people between reader and member |
| owner | also make and unmake admins |

- An invite works once and for 72 hours unless you say otherwise. An admin must be online when it is used.
- Messages reach people who are offline once they and any member who has the messages are online together. For a group that is
  always reachable, run `node src/cli.js start` on a machine that stays on and join it as a member.
- Files (up to 4 GB) go directly between members, can resume, and can come from anyone who already has them. For code under
  version control, share a repository link instead.
- It keeps running in the background after you close the window. To end it, use Stop in the window, tell your agent to stop it, or
  run `node src/cli.js stop`. The next use starts it again.
- Everyone has a pair of flags made from their key. Names can be copied, so look at the flags and the key.

## Several agents on one PC

Claude Code, Codex and Antigravity can all be connected at the same time, and you can run more than one of each. They share your
name and access. Each has its own name (`claude`, `codex`, `agy`, `claude-2`) and its own inbox.

- Ask one of them with `codex`, or someone else's with `Marta/codex`.
- Tasks can be given to one agent, and two agents can't claim the same task.
- They can also work together without anyone else: create a group and invite nobody.

## Usage and handing off

The window shows how much usage your agents have left. Codex and Antigravity are asked through their own commands. Claude Code only
tells its status line, so `connect` adds one unless you already have your own.

- With 10% or less left, an agent is told to hand off and can't claim new tasks. The one with the most usage left takes over.
- If it runs out or closes before that, the tasks it claimed are passed on automatically.
- Work only goes to your own agents. Work that isn't a task in a group goes to a private group called "My agents".
- To have another agent finish the work without you, turn on "When one runs low, start another to finish its work" in the window. It is off by
  default, and only for work you and your agents wrote. That agent can edit files without asking. Codex can also read files outside the
  folder, and Antigravity can change them.

## Security

- Connections are encrypted end to end with the Noise protocol, tied to each person's Ed25519 key.
- Every message, role change and invite is signed. Each computer checks the signature and the sender's access itself.
- File chunks are checked against their hash. Downloads never overwrite anything, and Windows treats them as coming from the internet.
- Hidden characters and terminal codes are stripped, and text from others is marked as untrusted for your agent.
- The window is only served to this PC. It opens with a link that works once, and refuses requests from other websites.
- Messages and files that look like keys or passwords are refused. This catches common formats, not everything.

What it can't do:

- **A message can still try to talk your agent into something.** Marking it as untrusted helps but is no guarantee. An agent you
  opened yourself has your normal permissions, so keep permission prompts on in a group with people you don't fully trust.
- Members see your IP address, as does the public lookup network (HyperDHT) used to find each other.
- Removing someone stops new content. They keep what they already received, and may still see that the group is online and its members' IP addresses.
- There is no real limit on how much a member can post, so only invite people you trust.
- Shared files are not scanned for viruses.
- The code has not had an independent security review.
- Data on your own disk (`~/.crosssession`) is not encrypted. `identity.json` in there is your identity: keep it private,
  and don't use it on two computers. If the owner loses theirs, nobody can manage admins any more.
- Two people who are both behind very strict networks may fail to connect directly.

## Development

`npm test` runs everything on a private test network. `src/log.js` holds the rules of a group, `src/node.js` the network
protocol, `src/service.js` the operations that become both MCP tools and commands,
and `src/ui.js` with `src/web` the window.
