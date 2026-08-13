// Shopify Wishlist API - Vercel Serverless Function
// Stores wishlist entries as Shopify Metaobjects (visible in Shopify Admin)

const SHOPIFY_STORE = process.env.SHOPIFY_STORE_URL;   // yourstore.myshopify.com
const SHOPIFY_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const API_SECRET = process.env.WISHLIST_API_SECRET || '';

// BusinessOnBot Smart Automation — "Custom Webhook" trigger URL.
// Create this in BusinessOnBot dashboard > Smart Automation > Create Automation
// > Trigger Type: Custom Webhook. Set the 5-hour delay + WhatsApp template
// there — BusinessOnBot handles the timing, this endpoint just fires the event.
const BUSINESSONBOT_WEBHOOK_URL = process.env.BUSINESSONBOT_WEBHOOK_URL || '';
// The "platform" identifier BusinessOnBot's dashboard shows in the sample
// payload for this automation (e.g. "sumannathwani") — must match exactly.
const BUSINESSONBOT_PLATFORM = process.env.BUSINESSONBOT_PLATFORM || 'sumannathwani';
// Public storefront domain used to build a product link inside the WhatsApp
// template (defaults to the myshopify.com domain if not set separately).
const STOREFRONT_URL = process.env.STOREFRONT_URL || `https://${SHOPIFY_STORE}`;
// Only one BusinessOnBot webhook fires per phone within this many hours —
// matches the automation's 5hr delay so a customer gets one consolidated
// reminder per session instead of one message per product added.
const WEBHOOK_WINDOW_HOURS = Number(process.env.WEBHOOK_WINDOW_HOURS || 5);

// ─── Shopify GraphQL helper ───────────────────────────────────────────────────
async function gql(query, variables = {}) {
  const res = await fetch(
    `https://${SHOPIFY_STORE}/admin/api/2024-10/graphql.json`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': SHOPIFY_TOKEN,
      },
      body: JSON.stringify({ query, variables }),
    }
  );
  if (!res.ok) throw new Error(`Shopify API error: ${res.status} ${await res.text()}`);
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

// ─── CORS Helper - Handle www and non-www variants ──────────────────────────────
function getCORSOrigin(requestOrigin) {
  // If wildcard, allow all
  if (ALLOWED_ORIGIN === '*') return '*';
  
  // Exact match
  if (requestOrigin === ALLOWED_ORIGIN) return ALLOWED_ORIGIN;
  
  // Check www variants
  const withoutWww = ALLOWED_ORIGIN.replace('https://www.', 'https://');
  const withWww = ALLOWED_ORIGIN.replace('https://', 'https://www.');
  
  if (requestOrigin === withoutWww || requestOrigin === withWww) {
    return requestOrigin; // Return the actual requesting origin
  }
  
  // Default to ALLOWED_ORIGIN if no match
  return ALLOWED_ORIGIN;
}

// ─── Main handler ─────────────────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  // Get the requesting origin
  const requestOrigin = req.headers.origin || '';
  const corsOrigin = getCORSOrigin(requestOrigin);
  
  res.setHeader('Access-Control-Allow-Origin', corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-wishlist-secret');
  res.setHeader('Vary', 'Origin');

  if (req.method === 'OPTIONS') return res.status(200).end();

  // Secret key validation (lightweight protection)
  if (API_SECRET && req.headers['x-wishlist-secret'] !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    if (req.method === 'POST')   return await addToWishlist(req, res);
    if (req.method === 'GET')    return await getWishlist(req, res);
    if (req.method === 'DELETE') return await removeFromWishlist(req, res);
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[Wishlist API Error]', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// ─── Add to wishlist ──────────────────────────────────────────────────────────
async function addToWishlist(req, res) {
  const {
    phone, product_id, product_title, customer_name,
    product_handle, variant_id, product_image, product_price,
  } = req.body || {};

  if (!phone || !product_id) {
    return res.status(400).json({ error: 'phone and product_id are required' });
  }

  const cleanPhone = sanitizePhone(phone);
  if (cleanPhone.length < 7) {
    return res.status(400).json({ error: 'Invalid phone number' });
  }

  // Prevent duplicate entries
  const existingId = await findEntry(cleanPhone, String(product_id));
  if (existingId) {
    return res.status(200).json({ success: true, alreadyExists: true, id: existingId });
  }

  const data = await gql(
    `mutation CreateWishlistEntry($fields: [MetaobjectFieldInput!]!) {
       metaobjectCreate(metaobject: {
         type: "wishlist_entry",
         fields: $fields
       }) {
         metaobject { id handle }
         userErrors { field message }
       }
     }`,
    {
      fields: [
        { key: 'phone',           value: cleanPhone },
        { key: 'customer_name',   value: customer_name   || '' },
        { key: 'product_id',      value: String(product_id) },
        { key: 'product_title',   value: product_title   || '' },
        { key: 'product_handle',  value: product_handle  || '' },
        { key: 'variant_id',      value: String(variant_id || '') },
        { key: 'product_image',   value: product_image   || '' },
        { key: 'product_price',   value: String(product_price || '') },
        { key: 'added_at',        value: new Date().toISOString() },
      ],
    }
  );

  const errors = data.metaobjectCreate.userErrors;
  if (errors.length) return res.status(400).json({ error: errors });

  // Debounce: if this customer already has another wishlist entry within
  // the last WEBHOOK_WINDOW_HOURS, a WhatsApp reminder is already queued
  // for them — skip firing a second webhook so they don't get one message
  // per product. Most companies send a single "items waiting for you"
  // reminder per session, not one per SKU.
  const alreadyTriggered = await hasRecentEntry(cleanPhone, String(product_id), WEBHOOK_WINDOW_HOURS);
  if (!alreadyTriggered) {
    await notifyBusinessOnBot({
      phone: cleanPhone,
      customer_name,
      product_id,
      product_title,
      product_handle,
      variant_id,
      product_image,
      product_price,
      added_at: new Date().toISOString(),
    });
  }

  return res.status(201).json({
    success: true,
    id: data.metaobjectCreate.metaobject.id,
  });
}

// True if this phone already has another wishlist entry (besides the one
// just created for excludeProductId) added within the last `hours` hours —
// meaning a reminder webhook has already been fired for this customer and
// a second one should be skipped.
async function hasRecentEntry(phone, excludeProductId, hours) {
  const entries = await fetchEntriesByPhone(phone);
  const cutoff = Date.now() - hours * 60 * 60 * 1000;
  return entries.some(e => {
    if (e.product_id === excludeProductId) return false;
    const addedAt = new Date(e.added_at).getTime();
    return addedAt >= cutoff;
  });
}

// ─── BusinessOnBot Custom Webhook notification ────────────────────────────────
// Sends the wishlist event to BusinessOnBot's Smart Automation webhook. The
// 5-hour delay and the WhatsApp template itself are configured entirely on
// the BusinessOnBot dashboard (Smart Automation > Custom Webhook trigger),
// so this function's only job is to pass along the fields the automation's
// template variables are mapped to.
async function notifyBusinessOnBot(entry) {
  if (!BUSINESSONBOT_WEBHOOK_URL) return; // not configured yet — no-op

  // Template now hardcodes the wishlist page link directly in the body text,
  // so only the customer's name needs to be passed as a variable.
  const variables = {
    customername: entry.customer_name || '',
  };

  const payload = {
    platform: BUSINESSONBOT_PLATFORM,
    phone: entry.phone,
    variables,
    noOfVariables: Object.keys(variables).length,
  };

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(BUSINESSONBOT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) {
      console.error('[BusinessOnBot webhook] non-OK response:', res.status, await res.text());
    }
  } catch (err) {
    // Log only — a failed/slow webhook call must never fail the wishlist add.
    console.error('[BusinessOnBot webhook] failed:', err.message);
  }
}

// ─── Get wishlist by phone ────────────────────────────────────────────────────
async function getWishlist(req, res) {
  const phone = req.query?.phone;
  if (!phone) return res.status(400).json({ error: 'phone query param is required' });

  const entries = await fetchEntriesByPhone(sanitizePhone(phone));
  return res.status(200).json({ wishlist: entries });
}

// ─── Remove from wishlist ─────────────────────────────────────────────────────
async function removeFromWishlist(req, res) {
  const { phone, product_id } = req.body || {};
  if (!phone || !product_id) {
    return res.status(400).json({ error: 'phone and product_id are required' });
  }

  const id = await findEntry(sanitizePhone(phone), String(product_id));
  if (!id) return res.status(404).json({ error: 'Wishlist entry not found' });

  await gql(
    `mutation DeleteWishlistEntry($id: ID!) {
       metaobjectDelete(id: $id) {
         deletedId
         userErrors { field message }
       }
     }`,
    { id }
  );

  return res.status(200).json({ success: true });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
async function fetchEntriesByPhone(phone) {
  let allNodes = [];
  let cursor = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const data = await gql(
      `query FetchWishlist($after: String) {
         metaobjects(type: "wishlist_entry", first: 250, after: $after) {
           nodes {
             id
             fields { key value }
           }
           pageInfo { hasNextPage endCursor }
         }
       }`,
      { after: cursor }
    );

    const { nodes, pageInfo } = data.metaobjects;
    allNodes = allNodes.concat(nodes);
    hasNextPage = pageInfo.hasNextPage;
    cursor = pageInfo.endCursor;
  }

  return allNodes
    .filter(node => {
      const f = node.fields.find(x => x.key === 'phone');
      return f && f.value === phone;
    })
    .map(node => ({
      id: node.id,
      ...Object.fromEntries(node.fields.map(f => [f.key, f.value])),
    }));
}

async function findEntry(phone, product_id) {
  const entries = await fetchEntriesByPhone(phone);
  const found = entries.find(e => e.product_id === product_id);
  return found ? found.id : null;
}

function sanitizePhone(phone) {
  // Keep digits, +, spaces, dashes, parentheses; strip everything else
  return String(phone).replace(/[^\d+\s\-()]/g, '').trim().substring(0, 20);
}
