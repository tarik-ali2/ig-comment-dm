# IG Comment -> DM Bot v2 (ManyChat-style)

Flow:
1. Comment me keyword match hua -> turant **public reply with @mention** + DM me **"Yes, send it"** button
2. Button dabaya -> **"Follow me first"** (View profile + I've followed)
3. "I've followed" -> follow check (`is_user_follow_business`) -> follow kiya to content deliver | nahi kiya to retry message

## Run
```
npm install
cp .env.example .env     # values bharo
npm test                 # mock test, Meta ke bina chalta hai
npm start
```

Startup log me dekho: `[startup] token OK -> @username` ya `TOKEN/ID CHECK FAIL`.

## .env keys
- `APP_SECRET` — webhook signature secret. Meta App secret (App settings > Basic) aur Instagram app secret (API setup page) — pakka na ho to dono comma se: `secret1,secret2`
- `IG_ACCESS_TOKEN` — EAA... (Unified login, graph.facebook.com) ya IGAA... (Instagram login, graph.instagram.com)
- `IG_USER_ID` — numeric Instagram user ID
- `IG_USERNAME` — Instagram username
- `VERIFY_TOKEN` — koi random string, webhook verify ke liye
- `IG_ACCESS_TOKEN` ke pehle "EAA" se start hota hai to code khud graph.facebook.com v27.0 use karta hai, "IGAA" se start hota hai to graph.instagram.com v21.0
- EAA token kabhi expire nahi hota, refresh ki zarurat nahi. IGAA token 60 din ka hota hai, bot khud refresh karta hai.

## Meta setup (Dev Mode, free)
1. [developers.facebook.com](https://developers.facebook.com/) -> Business app -> Instagram product -> **"API setup with Instagram login"**
2. IG account Business/Creator hona chahiye
3. **App Roles > Instagram Testers** me apna username add karo, phir Instagram pe invite accept karo
4. Instagram API setup page se **Instagram app secret** copy karo (APP_SECRET ke liye)
5. Permissions select karo: `instagram_business_basic`, `instagram_business_manage_comments`, `instagram_business_manage_messages`
6. **Generate Token** -> copy karo (IG_ACCESS_TOKEN ke liye)
7. Usi page se **IG User ID** bhi copy karo
8. Webhooks -> Instagram -> Callback URL: `https://YOUR-DOMAIN/webhook`, Verify token = .env wala VERIFY_TOKEN
9. Subscribe fields: **comments**, **messages**, **messaging_postbacks** (buttons ke liye zaruri)

## rules.json
```json
{
  "rules": [{
    "id": "unique-id",
    "keywords": ["prompt", "link"],
    "match": "contains",
    "mediaId": null,
    "requireFollow": true,
    "publicReplies": ["@{{username}} DM check karo"],
    "openingMessage": { "text": "Tap Yes to get it", "button": "Yes, send it" },
    "followMessage": { "text": "Follow karo pehle", "profileButton": "View profile", "confirmButton": "I've followed" },
    "notFollowedMessage": "Pehle follow karo",
    "deliver": [
      { "type": "text", "text": "Yeh raha content" },
      { "type": "button", "text": "Link", "title": "Open", "url": "https://..." },
      { "type": "image", "url": "https://..." }
    ]
  }]
}
```

- `keywords` — JSON array, match: `contains` (substring) ya `exact`
- `mediaId` — null = har post pe match, specific ID = sirf wahi post
- `publicReplies` — random pick hota hai, `{{username}}` me @mention replace hota hai
- `deliver` types: `text`, `button` (web_url), `image`, `video`, `audio`, `file`
- `requireFollow: false` karo to follow-gate skip ho jata hai

Image/PDF ke liye public URL chahiye (Supabase Storage, Cloudinary, Drive direct link).

## Deploy
**Render (free):**
- GitHub pe push -> Render -> New -> Blueprint (render.yaml auto-detect)
- Env vars bharo (.env wale 5)
- Webhook URL: `https://<service>.onrender.com/webhook`
- Free tier 15 min idle pe sleep hota hai. Fix: UptimeRobot se `/health` har 5 min ping karo.

**Hostinger:** Node.js sirf Business/Cloud/VPS plans me chalta hai.

## Limits
- Private reply: 1 comment = 1 message, 7 din ke andar
- Button dabane ke baad 24 ghante tak free messages allowed
- Public reply aur DM button dono ek saath (parallel) jaate hain
