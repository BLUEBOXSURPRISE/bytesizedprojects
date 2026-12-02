# Voxee 1.021

Voxee is a beginner 3D game language. Write a few lines, get a working 3D game, and share it.

Live at https://bytesizedprojects.com

```
createmeshproperties(sphere/red/1)
setpointproperty X(0)Y(0.5)Z(0)
oneventinputproperties(W) motionproperties(1/X/5)
```

## Site
- `/` home, `/editor/` playground, `/explore/` shared projects, `/play/<id>` a project, `/user/<name>` a profile, `/mod/` moderation
- `js/engine.js` the language and 3D runtime, `js/api.js` sharing + identity, `css/site.css` styles
- Voxee files use the `.vx` extension. See `examples/`.

## Sharing server
`server/` is a Cloudflare Worker with a D1 database (`npx wrangler deploy` inside `server/`).
There are no accounts: each browser keeps a secret key in localStorage and picks a display name.
Roles: user, moderator, admin.
