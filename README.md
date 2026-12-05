# IG Comment -> DM Bot v2 (ManyChat-style)

Flow:
1. Comment me keyword (PROMPT / LINK / PDF / CLAUDE) -> turant **public reply with @mention** + DM me **"Yes, send it"** button
2. Button dabaya -> **"Follow me first"** (View profile + I've followed)
3. "I've followed" -> follow check (`is_user_follow_business`) -> follow kiya to content (text, link button, image, video, PDF) | nahi kiya to retry message

## Run
```
npm install
cp .env.example .env     # values bharo
npm test                 # mock test, Meta ke bina chalta hai
npm start
```

## Meta setup (Dev Mode, free)
1. developers.facebook.com -> Business app -> Instagram product -> "API setup with Instagram login"
2. IG account Business/Creator; App Roles me Instagram Tester add + accept
3. Token generate karo (long-lived), IG User ID copy
4. **APP_SECRET = Instagram app secret** (Meta app secret nahi, wo wrong signature dega)
5. Webhooks -> Instagram -> Callback `https://YOUR-DOMAIN/webhook`, verify token = .env wala
6. Subscribe fields: **comments**, **messages**, **messaging_postbacks** (buttons ke liye zaruri)
7. Permissions: instagram_business_basic, instagram_business_manage_comments, instagram_business_manage_messages

## rules.json
- keywords, match (contains/exact), mediaId (null = har post)
- publicReplies: random pick, `{{username}}` = @mention
- openingMessage / followMessage / notFollowedMessage: text + button names
- requireFollow: false karo to follow-gate skip
- deliver: `text`, `button` (text+title+url), `image`, `video`, `audio`, `file` (PDF URL)

Image/PDF ke liye public URL chahiye (Supabase Storage / Drive direct link).

## Deploy (apne account ke liye, free)
**Render (free):** GitHub pe push -> Render -> New -> Blueprint (render.yaml auto-detect) ya Web Service
(Build `npm install`, Start `npm start`) -> env vars bharo (.env wale 5) -> deploy.
Webhook URL: `https://<service>.onrender.com/webhook`

- Free service 15 min idle pe sleep hoti hai, wapas uthne me ~1 min lagta hai -> pehla comment late reply dega.
  Fix: UptimeRobot (free) se `https://<service>.onrender.com/health` har 5 min ping karo (750 free hours/month ek service ko 24x7 chalane ke liye kaafi hain).
- **Token types:** `EAA...` (Meta ke Unified login ka "Generate token") graph.facebook.com v27.0 par chalta hai, expire nahi hota, refresh ki zarurat nahi.
  `IGAA...` (Instagram login) graph.instagram.com par chalta hai, 60 din ka hota hai, bot khud har 24 ghante refresh karta hai
  (Render par restart pe refreshed token ja sakta hai, isliye IGAA ho to ~50 din me naya token env me daalo).
- Server start hote hi logs me `[startup] token OK -> @username` dikhna chahiye. `TOKEN/ID CHECK FAIL` dikhe to token ya IG_USER_ID galat hai.

**Hostinger:** Node.js sirf Business/Cloud/VPS plans me chalta hai, normal Premium shared me nahi.
Start command `npm start`, port env se leta hai.

## Limits
- Private reply: 1 comment = 1 message, 7 din ke andar (isliye pehla message sirf button wala)
- Button dabane ke baad 24 ghante tak free messages allowed
