# Voices Playground

## Local server restart

After each completed application change, run the relevant checks and `npm run build`, then automatically restart the Voices Playground local production server with `npm start` before handing off. Do not wait for a separate restart request. A browser refresh does not reload backend code.

Before restarting, identify the exact Voices Playground listener on `127.0.0.1:4310` and check Arena, Scoring, Azure Voices Studio, and script generation for active or queued work. Do not interrupt jobs or resumable runs. Completed previews are not a blocker when their scripts can be recovered from Request history or saved exports; verify that first, since restarting clears in-memory previews. If the restart would lose unrecoverable work, leave the server running and explain why. Verify the replacement server responds on port 4310 before reporting success. Leave open browser tabs and unsaved drafts untouched.
