const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const { createClient } = require('@supabase/supabase-js');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const rateLimit = require('express-rate-limit');
const { GoogleGenAI } = require('@google/genai');

// Load environment variables
dotenv.config();

// ✅ ENV VALIDATION
const requiredEnv = [
  'SUPABASE_URL',
  'SUPABASE_KEY',
  'SUPABASE_JWT_SECRET',
  'GEMINI_API_KEY'
];

requiredEnv.forEach((key) => {
  if (!process.env[key]) {
    console.error(`❌ Missing ENV: ${key}`);
    process.exit(1);
  }
});

// ✅ FIX: parse timeout once at startup, not per-request
const AI_TIMEOUT = parseInt(process.env.REQUEST_TIMEOUT) || 20000;

// Initialize Express
const app = express();
const PORT = process.env.PORT || 8001;

// ✅ CORS (multi-origin support)
const allowedOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',')
  : ['*'];

app.use(cors({
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Supabase client
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
});

// ✅ Rate limiters
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: { detail: 'Too many requests, slow down' }
});

// ✅ FIX: upload route now has its own rate limiter
const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: { detail: 'Too many upload requests, slow down' }
});

// ==================== MIDDLEWARE ====================
const authenticateToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
      return res.status(401).json({ detail: 'No token provided' });
    }

    const { data, error } = await supabase.auth.getUser(token);

    if (error || !data.user) {
      return res.status(401).json({ detail: 'Invalid token' });
    }

    req.userId = data.user.id;
    req.userEmail = data.user.email;

    next();
  } catch (err) {
    return res.status(401).json({ detail: 'Invalid token' });
  }
};

// ==================== INPUT SANITIZATION ====================
// ✅ FIX: sanitize inputs to prevent prompt injection
function sanitizeInput(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/[<>]/g, '')
    .replace(/`{3,}/g, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
    .slice(0, 2000);
}

// ==================== AI HELPERS ====================
// ✅ FIX: removed unused `jwt` import; genAI initialized once
const genAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

function safeJSONParse(text) {
  if (!text) return { raw_response: '' };
  try {
    return JSON.parse(
      text.replace(/```json/g, '').replace(/```/g, '').trim()
    );
  } catch (err) {
    console.error('❌ JSON Parse Error:', text);
    return { raw_response: text };
  }
}

async function generateContentWithAI(prompt) {
  const fullPrompt = `
You are an expert marketing content creator. Generate highly relevant, engaging, and conversion-focused marketing content.

${prompt}
`;

  return await Promise.race([
    (async () => {
      const response = await genAI.models.generateContent({
        model: 'gemini-2.5-flash-lite',
        contents: fullPrompt,
      });

      let text =
        response.text ||
        response.output_text ||
        response.candidates?.[0]?.content?.parts?.[0]?.text ||
        '';

      if (!text) throw new Error('Empty response from AI');

      text = text.replace(/```json/g, '').replace(/```/g, '').trim();
      return text;
    })(),

    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('AI timeout')), AI_TIMEOUT)
    )
  ]);
}

async function generatePosterDesign(productDesc, category, tone) {
  const prompt = `
IMPORTANT: Return ONLY valid JSON. Do not include explanations, markdown, or code blocks.
Product: ${productDesc}
Category: ${category}
Tone: ${tone}

Create a compelling poster design that directly showcases this specific product. Generate in JSON:
{
  "title": "Catchy headline directly about THIS product (max 6 words)",
  "subtitle": "Specific benefit of THIS product (max 10 words)",
  "main_text": "Key feature or unique selling point of THIS product (15-20 words)",
  "cta_text": "Action-oriented CTA (2-4 words like 'Get Yours Now', 'Order Today')",
  "color_scheme": "Suggest colors matching the product category",
  "layout_suggestion": "Describe visual layout for THIS specific product"
}
`;

  try {
    const response = await generateContentWithAI(prompt);
    return safeJSONParse(response);
  } catch (error) {
    console.error('Poster design error:', error.message);
    return {
      title: `${category} Special`,
      subtitle: 'Limited Time Offer',
      main_text: `Experience premium ${category} products`,
      cta_text: 'Shop Now',
      color_scheme: 'Modern and vibrant',
      layout_suggestion: 'Center-aligned with product focus'
    };
  }
}

// ==================== ROUTES ====================

// Health check
app.get('/api', (req, res) => {
  res.json({ message: 'CampaignAI API v2.0 (Node.js)' });
});

// Upload reference image
app.post('/api/storage/upload', authenticateToken, uploadLimiter, upload.single('file'), async (req, res) => {
  console.log('UPLOAD ROUTE HIT');
  try {
    if (!req.file) {
      return res.status(400).json({ detail: 'No file uploaded' });
    }

    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedTypes.includes(req.file.mimetype)) {
      return res.status(400).json({ detail: 'Invalid file type' });
    }

    const fileExt = req.file.originalname.split('.').pop() || 'jpg';
    const filename = `${uuidv4()}.${fileExt}`;
    const filePath = `${req.userId}/${filename}`;

    const { data, error } = await supabase.storage
      .from('reference-images')
      .upload(filePath, req.file.buffer, {
        contentType: req.file.mimetype,
        cacheControl: '3600'
      });

    if (error) {
      console.error('Upload error:', error);
      return res.status(500).json({ detail: error.message });
    }

    const { data: publicUrlData } = supabase.storage
      .from('reference-images')
      .getPublicUrl(filePath);

    res.json({
      success: true,
      filename,
      path: filePath,
      url: publicUrlData.publicUrl,
      size: req.file.size
    });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ detail: 'Upload failed' });
  }
});

// Generate campaign
app.post('/api/campaigns/generate', authenticateToken, aiLimiter, async (req, res) => {
  try {
    const {
      product_description,
      category,
      subcategory,
      campaign_type,
      tone,
      reference_image_url
    } = req.body;

    if (!product_description || !category || !subcategory || !campaign_type) {
      return res.status(400).json({ detail: 'Missing required fields' });
    }

    // ✅ FIX: validate campaign_type
    const validCampaignTypes = ['social_media', 'email', 'meta_ads'];
    if (!validCampaignTypes.includes(campaign_type)) {
      return res.status(400).json({
        detail: 'Invalid campaign_type. Must be one of: social_media, email, meta_ads'
      });
    }

    // ✅ FIX: sanitize all user inputs before injecting into AI prompts
    const safeProduct     = sanitizeInput(product_description);
    const safeCategory    = sanitizeInput(category);
    const safeSubcategory = sanitizeInput(subcategory);
    const safeTone        = sanitizeInput(tone || 'professional');

    const basePrompt = `
IMPORTANT: Generate content SPECIFICALLY for this product/service:

Product Description: ${safeProduct}
Category: ${safeCategory}
Subcategory: ${safeSubcategory}
Tone: ${safeTone}

Make sure all content is directly relevant and mentions specific details about THIS product.
`;

    let rawResponse;

    // ✅ FIX: social_media now has the correct social media prompt
    //         (previously it used the email prompt by mistake)
    if (campaign_type === 'social_media') {
      rawResponse = await generateContentWithAI(basePrompt + `
IMPORTANT: Return ONLY valid JSON. Do not include explanations, markdown, or code blocks.

Generate social media posts for THIS SPECIFIC product across platforms. Return JSON:
{
  "instagram_caption": "Engaging Instagram caption (150-200 chars, no hashtags here)",
  "instagram_hashtags": "#tag1 #tag2 #tag3 #tag4 #tag5 (relevant hashtags as a single string)",
  "facebook_post": "Facebook post highlighting THIS product's benefits (100-150 words)",
  "facebook_hashtags": "#tag1 #tag2 #tag3 (relevant hashtags as a single string)",
  "poster_title": "Short catchy poster title for THIS product (max 6 words)",
  "poster_description": "One line poster description for THIS product (max 15 words)"
}
`);
    } else if (campaign_type === 'email') {
      rawResponse = await generateContentWithAI(basePrompt + `
IMPORTANT: Return ONLY valid JSON. Do not include explanations, markdown, or code blocks.

Generate email campaign for THIS SPECIFIC product. Return JSON:
{
  "subject_line": "Compelling subject about THIS product (50-60 chars)",
  "preview_text": "Preview mentioning THIS product's key benefit",
  "email_body": "Engaging email body about THIS product (200-300 words)",
  "cta_text": "Action button text for THIS product",
  "ps_line": "PS line with urgency for THIS product"
}
`);
    } else if (campaign_type === 'meta_ads') {
      rawResponse = await generateContentWithAI(basePrompt + `
IMPORTANT: Return ONLY valid JSON. Do not include explanations, markdown, or code blocks.

Generate Meta ad for THIS SPECIFIC product. Return JSON:
{
  "primary_text": "Ad copy about THIS product (125 chars)",
  "headline": "Attention-grabbing headline for THIS product (40 chars)",
  "description": "THIS product's key benefit (30 chars)",
  "cta": "Call-to-action for THIS product",
  "target_audience": "Specific audience interested in THIS product",
  "visual_text": "Text overlay mentioning THIS product"
}
`);
    }

    // ✅ FIX: guard against undefined rawResponse
    if (!rawResponse) {
      return res.status(500).json({ detail: 'No content generated' });
    }

    const content = safeJSONParse(rawResponse);

    // ✅ FIX: always generate poster design for ALL campaigns,
    //         not only when reference_image_url is provided
    const posterDesign = await generatePosterDesign(safeProduct, safeCategory, safeTone);

    const { data, error } = await supabase
      .from('campaigns')
      .insert({
        user_id: req.userId,
        campaign_type,
        category:            safeCategory,
        subcategory:         safeSubcategory,
        product_description: safeProduct,
        tone:                safeTone,
        content,
        poster_design:       posterDesign,
        reference_image_url: reference_image_url || null
      })
      .select()
      .single();

    if (error) {
      console.error('Database error:', error);
      return res.status(500).json({ detail: error.message });
    }

    res.json(data);
  } catch (error) {
    console.error('Generate error:', error);
    res.status(500).json({ detail: error.message });
  }
});

// Get all campaigns
app.get('/api/campaigns', authenticateToken, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('campaigns')
      .select('*')
      .eq('user_id', req.userId)
      .order('created_at', { ascending: false });

    if (error) return res.status(500).json({ detail: error.message });

    res.json(data);
  } catch (error) {
    console.error('Get campaigns error:', error);
    res.status(500).json({ detail: error.message });
  }
});

// Get single campaign
app.get('/api/campaigns/:id', authenticateToken, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('campaigns')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.userId)
      .single();

    if (error) return res.status(404).json({ detail: 'Campaign not found' });

    res.json(data);
  } catch (error) {
    console.error('Get campaign error:', error);
    res.status(500).json({ detail: error.message });
  }
});

// Delete campaign
app.delete('/api/campaigns/:id', authenticateToken, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('campaigns')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', req.userId)
      .select();

    if (error || !data.length) {
      return res.status(404).json({ detail: 'Campaign not found' });
    }

    res.json({ message: 'Campaign deleted' });
  } catch (error) {
    console.error('Delete error:', error);
    res.status(500).json({ detail: error.message });
  }
});

// Get dashboard stats
app.get('/api/dashboard/stats', authenticateToken, async (req, res) => {
  try {
    const { data: campaigns, error } = await supabase
      .from('campaigns')
      .select('*')
      .eq('user_id', req.userId);

    if (error) return res.status(500).json({ detail: error.message });

    const total = campaigns.length;

    const contentUsage = [
      { type: 'Social Media', count: campaigns.filter(c => c.campaign_type === 'social_media').length },
      { type: 'Email',        count: campaigns.filter(c => c.campaign_type === 'email').length },
      { type: 'Meta Ads',     count: campaigns.filter(c => c.campaign_type === 'meta_ads').length }
    ];

    // ✅ FIX: real growth data from actual DB records (was hardcoded before)
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const now = new Date();
    const growthData = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(now);
      d.setDate(now.getDate() - (6 - i));
      const dayLabel = dayNames[d.getDay()];
      const dateStr  = d.toISOString().split('T')[0];
      const count    = campaigns.filter(c =>
        new Date(c.created_at).toISOString().split('T')[0] === dateStr
      ).length;
      return { date: dayLabel, count };
    });

    res.json({
      total_campaigns:  total,
      total_assets:     total,
      active_campaigns: total,
      downloads:        total * 2,
      content_usage:    contentUsage,
      growth_data:      growthData
    });
  } catch (error) {
    console.error('Stats error:', error);
    res.status(500).json({ detail: error.message });
  }
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ CampaignAI Backend running on port ${PORT}`);
  console.log(`📡 API: http://localhost:${PORT}/api`);
  console.log(`🔗 Supabase: ${process.env.SUPABASE_URL}`);
});

module.exports = app;