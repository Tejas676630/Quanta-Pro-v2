# Quanta Pro — Deploy in 3 Steps

## Step 1 — Get Groq API Key (free, 30 seconds)
1. Go to https://console.groq.com
2. Sign up → API Keys → Create API Key
3. Copy the key (starts with gsk_...)

## Step 2 — Upload to GitHub
1. Go to https://github.com/new → create a new private repo
2. Drag and drop ALL these files into the repo

## Step 3 — Deploy on Railway
1. Go to https://railway.app → Sign in with GitHub
2. New Project → Deploy from GitHub repo → select your repo
3. Click Variables tab and add:

   GROQ_API_KEY     = gsk_your_key_here
   JWT_SECRET       = any_long_random_string
   PORT             = 3000

4. Wait ~60 seconds → Railway gives you a live URL

Done! Your app is live.

---

## Your email (palecha.tejas@gmail.com) is pre-set as Elite tier.
Just register with that email and you automatically get Elite access.

## Optional Stripe payments
Add STRIPE_SECRET_KEY, STRIPE_PRO_PRICE, STRIPE_ELITE_PRICE to Railway Variables.
Without them, the app works fine — upgrades just show "not configured".

## Local development
  cp .env.example .env   # add your GROQ_API_KEY
  npm install
  npm start
  open http://localhost:3000
