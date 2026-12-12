# ForgeX desktop redesign preview

This is a static, browser-only UI prototype with sample data. It does not connect to the ForgeX runtime, read project files, or change Git state.

From the repository root, serve it locally with:

```powershell
python -m http.server 4173 --bind 127.0.0.1 --directory apps/desktop/prototype
```

Then open `http://127.0.0.1:4173` in a browser. The prototype has responsive layouts and demo interactions for the workspace, chat, task history, and Git changes.
