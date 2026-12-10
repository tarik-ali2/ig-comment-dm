# Click Bro — Instagram Comment → DM Bot (ManyChat-style)

**Phase 2: Multi-user auth, Connect Instagram, Meta OAuth**

Flow:
1. Comment me keyword match hua -> turant **public reply with @mention** + DM me **"Yes, send it"** button
2. Button dabaya -> **"Follow me first"** (View profile + I've followed)
3. "I've followed" -> follow check (`is_user_follow_business`) -> follow kiya to content deliver | nahi kiya to retry message

Automations ab **dashboard (`/admin`)** se banti hain aur Postgres (Neon) me save hoti hain. Change turant live, redeploy ki zarurat nahi.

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
- `DATABASE_URL` — Neon Postgres connection string. Khali ho to bot memory DB pe chalta hai (restart pe dashboard wale changes chale jaate hain)
- `ADMIN_PASSWORD` — dashboard login password. Khali ho to `/admin` band rehta hai (bot chalta rehta hai)
- `TOKEN_ENC_KEY` — (optional) DB me saved Instagram tokens ki encryption key. Na ho to `APP_SECRET` se banti hai. Ek baar set karke mat badlo, warna saved tokens decrypt nahi honge (.env wala account khud theek ho jata hai)
- `META_APP_ID` — Facebook App ID (OAuth ke liye)
- `META_APP_SECRET` — Facebook App Secret (OAuth token exchange ke liye)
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

## Connect Instagram via OAuth (Phase 2)
Dashboard > Settings me "Connect Instagram" button hai. Click karte hi Meta login page pe redirect ho jate hain. Login hone ke baad token automatically save ho jata hai (encrypted).

Required env vars:
- `META_APP_ID` — Facebook App ID
- `META_APP_SECRET` — Facebook App Secret
- `APP_SECRET` — Webhook signature secret (already required)

Steps:
1. Meta App dashboard -> Settings > Basic -> App ID aur App Secret copy karo
2. .env me `META_APP_ID` aur `META_APP_SECRET` add karo
3. Valid OAuth Redirect URIs me `https://YOUR-DOMAIN/api/admin/oauth/callback` add karo
4. Deploy karo, dashboard > Settings > "Connect Instagram"

## Dashboard (/admin)
`https://<service>.onrender.com/admin` kholo -> ADMIN_PASSWORD se login.

- **Desktop:** left sidebar. **Phone:** upar top bar + neeche tab bar (Home, Automations, **+ New**, Logs, Settings)

- **Home** — stats (triggers, DMs, live automations), recent activity, getting-started checklist
- **Automations** — ON/OFF toggle, edit, duplicate (copy OFF banti hai), delete, trigger count
- **New Automation** — 7 step wizard + live phone preview: Post chuno -> Trigger words -> Public reply -> Pehla DM -> Follow condition -> Deliver -> Review & Publish (draft bhi save hota hai)
- **Logs** — last 100 events, filter, errors laal me
- **Settings** — account, token status (sirf OK/FAIL), webhook URL copy, health check

Matching: comment ki post ka `media.id` dekha jata hai. Us post ke liye bani automation pehle, phir "Any post" wali. UTM toggle ON ho to link me `utm_source=ig_dm&utm_campaign=<automation-naam>` khud lagta hai.

### Phone app (PWA)
Click Bro phone pe app ki tarah install hota hai (manifest + service worker + icons):
- **Android (Chrome):** `/admin` kholo -> "Install" button (Home / Settings) ya menu ⋮ -> **Install app**
- **iPhone (Safari):** Share ⬆ -> **Add to Home Screen**

Service worker sirf offline page aur icons cache karta hai. API / login data kabhi cache nahi hota.

### Multi-account base
- Tables: `users` -> `ig_accounts` (token **AES-256-GCM encrypted**) -> `rules` / `events` (`ig_account_id`)
- Webhook ka `entry.id` (IG user ID) se account match hota hai, phir usi account ke rules aur token use hote hain
- Sirf ek account ho aur `entry.id` match na ho to wahi account use hota hai (purana behaviour safe)
- `.env` wala account har start pe `ig_accounts` me sync hota hai. IGAA ka refresh hua token bhi DB me (encrypted) save hota hai
- Purana DB (bina accounts) start pe khud migrate hota hai: saare rules/events .env wale account ko mil jaate hain
- Dashboard ab kisi bhi connected account ko manage kar sakta hai: Settings > "Connect Instagram" se 2nd+ account OAuth se joda jata hai (token encrypted + auto-switch). Har account ke aage **Manage / Reconnect / Disconnect** buttons hain — "Manage" karke usi ke automations/logs dekho, wapas primary par switch bhi ho sakta hai

Security: login cookie httpOnly + signed hai, 15 min me 10 galat password = block. Token/secret/password kabhi UI, API ya logs me nahi aate. Webhook routes public hi rehte hain (Meta ke liye).

### Neon Postgres setup
1. [neon.tech](https://neon.tech) -> free project banao
2. Dashboard -> **Connection string** copy karo (`postgresql://...?sslmode=require`)
3. Render -> service -> **Environment** -> `DATABASE_URL` me paste karo
4. Pehli baar start pe tables khud bante hain aur `rules.json` se rules seed hote hain (sirf jab table khali ho)

Startup log: `[db] Postgres connected` ya `[db] DATABASE_URL nahi hai -> memory DB`.

## rules.json (sirf pehli seed ke liye)
DB khali ho tab ye rules import hote hain. Uske baad sab kuch dashboard se.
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
- Env vars bharo (.env wale 7: upar ke 5 + `DATABASE_URL`, `ADMIN_PASSWORD`). `TOKEN_ENC_KEY` Blueprint khud random bana deta hai
- Purani Blueprint service hai to naye vars Render dashboard -> **Environment** me khud add karo (`TOKEN_ENC_KEY` optional)
- Webhook URL: `https://<service>.onrender.com/webhook`
- Free tier 15 min idle pe sleep hota hai. Fix: UptimeRobot se `/health` har 5 min ping karo.

**Hostinger:** Node.js sirf Business/Cloud/VPS plans me chalta hai.

## Limits
- Private reply: 1 comment = 1 message, 7 din ke andar
- Button dabane ke baad 24 ghante tak free messages allowed
- Public reply aur DM button dono ek saath jaate hain (account ki line me, neeche dekho)

## Account safety (Meta suspend na kare)
Bot sirf Meta ke official API se chalta hai (password/scraping nahi) aur sirf unhe DM karta hai jinhone comment kiya ya button dabaya. Upar se ye guards hain:

| Guard | Kya karta hai | Default (env) |
|---|---|---|
| Gap | Ek account se do comment-DM ke beech 2–3 sec, ek saath burst nahi | `DM_GAP_MS=2000` |
| Hourly cap | Ghante me max 200 comment-DM; zyada aaye to **line me rukte hain** (skip nahi). Meta ka documented cap private replies ke liye 750/ghanta hai | `DM_HOURLY_LIMIT=200` |
| Daily cap | Din me max 1000; upar wale comment skip + Logs me "Daily DM limit" | `DM_DAILY_LIMIT=1000` (0 = off) |
| Warm-up | Naya connect hua account: din 1–2: 100, din 3–4: 200, din 5–7: 400, phir daily cap | `DM_WARMUP=on` |
| Step delay | Delivery messages ke beech 1–2 sec | `DM_STEP_DELAY_MS=1000` |
| STOP / START | DM me sirf "STOP" / "band karo" / "mat bhejo" / "unsubscribe" likhne par us insaan ko automation DM + public reply band (confirmation jata hai). "START" / "chalu karo" se wapas chalu. Logs me "STOP (DM band)" | hamesha on |

- Ye numbers hamare conservative choices hain, Meta ke official limits nahi. Meta limits badal sakta hai.
- Line aur gin'ti memory me hai: server restart pe line me ruke comments chale jaate hain; daily gin'ti DB se wapas aa jaati hai.
- Account pehle se automation chala raha hai to warm-up ki zarurat nahi: `DM_WARMUP=off`.
- Baaki DMs (STOP/START ke alawa) bot nahi chhedta — wo aap khud reply karo.
- Apni taraf se bhi: opening message me spammy words / bahut saare links mat daalo, aur comment-to-DM sirf apne posts pe chalao.
