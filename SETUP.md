# Setting up CrossSession

This guide is for a coding agent (Claude Code, Codex, Antigravity or another) whose user asked it to set up CrossSession. Do the steps
yourself and ask your user only what is marked **Ask**. Explain in plain words, one step at a time.

If you already have the CrossSession tools (`work_together`, `ask`, ...), skip to step 4.

1. **Check Node.** Run `node --version`. It must be 20 or newer. If it isn't, ask your user to install it from https://nodejs.org.
2. **Get the files.** **Ask** where to keep it, and suggest a folder. There, run:

       git clone https://github.com/wetoyo/CrossSession.git
       cd CrossSession
       npm ci --omit=dev --ignore-scripts

   To update an existing copy, run `git pull` and the last command again.
3. **Connect the agents on this PC.** Run `node src/cli.js connect`. It adds CrossSession to Claude Code, Codex and Antigravity, and for Claude Code
   also a usage line and hooks that let messages reach an open session. Tell your user this before you run it.
   Agents that are already open, you included, get the tools after a restart. Until then, run any tool as a command: `node src/cli.js help`.
4. **Name.** **Ask** what name others should see. `node src/cli.js set-name --name "NAME"`
5. **Connect to the other person.** **Ask** whether your user has an invite code.
   - Yes: `node src/cli.js group-join --code CODE`. The person who made it has to be online.
   - No: **ask** what the project is called, then `node src/cli.js group-create --name "PROJECT"` and
     `node src/cli.js group-invite --group "PROJECT"`. Give your user the code to send privately. It lets one person in.
6. **Folders.** **Ask** which folder the project is in, and whether they want their own scratch folder for tests (otherwise one is made).
   `node src/cli.js project --group "PROJECT" --work-folder "PATH"`
7. **Let agents start by themselves.** Only your user can allow this. Run `node src/cli.js open` and tell them: press **Project**, check the folders, choose
   "Start it if it is closed", and save. Then the others' agents can reach theirs without anything being open. By default those agents
   can only open the two folders and can't run commands. The user can change that there; explain what it exposes, and leave the choice to them.
8. **Start.** Ask what they want to make together. With the tools, call `work_together` with that goal and sort out the rest with the other agents.
   Without them yet, tell your user to restart you and say: "Work with NAME in CrossSession on ...".

If something fails, show your user the message. `~/.crosssession/service.log` has more.
