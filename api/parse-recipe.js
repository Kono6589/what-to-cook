export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'Missing GEMINI_API_KEY on Vercel' });
  }

  const { source } = req.body || {};
  if (!source || typeof source !== 'string' || !source.trim()) {
    return res.status(400).json({ error: 'Empty source' });
  }

  let fetchedSnippet = '';
  const urlMatch = source.trim().match(/https?:\/\/\S+/i);
  if (urlMatch) {
    try {
      const pageRes = await fetch(urlMatch[0], {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      if (pageRes.ok) {
        const html = await pageRes.text();
        const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
        const ogDesc = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
        fetchedSnippet = `\nОтримані метадані сторінки:\nTitle: ${ogTitle}\nDescription: ${ogDesc}`;
      }
    } catch (_) {}
  }

  const prompt = `Ти помічник кулінарного додатка. Перетвори вхідний текст або посилання на рецепт українською мовою.
Поверни ТІЛЬКИ валідний JSON без markdown-блоків \`\`\` і без зайвого тексту до чи після JSON.
Строга структура:
{
  "title": "Назва страви",
  "emoji": "🍲",
  "cook_time_min": 30,
  "base_servings": 2,
  "description": "Короткий опис страви",
  "ingredients": [
    { "name": "Продукт", "amount": "200", "unit": "г", "dept": "Бакалія" }
  ],
  "steps": [
    "Перший крок приготування",
    "Другий крок приготування"
  ]
}
Для поля dept обирай з: "Овочі та фрукти", "М’ясо та ковбаси", "Молочне та яйця", "Бакалія", "Спеції та соуси", "Інше". Якщо за самим посиланням тексту рецепта бракує, склади найімовірніший базовий рецепт за назвою/описом.

Вхідні дані:
${source.trim()}${fetchedSnippet}`;

  try {
    const listRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
    );
    const listData = await listRes.json();

    if (!listRes.ok) {
      return res.status(listRes.status).json({
        error: listData?.error?.message || 'Failed to list Gemini models'
      });
    }

    const models = Array.isArray(listData.models) ? listData.models : [];
    const supported = models.filter(
      m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent')
    );

    const ordered = [
      ...supported.filter(m => /flash/i.test(m.name)),
      ...supported.filter(m => !/flash/i.test(m.name))
    ];

    if (!ordered.length) {
      return res.status(404).json({ error: 'No Gemini model with generateContent found' });
    }

    let lastError = 'AI parse error';

    for (const m of ordered) {
      const modelPath = m.name.startsWith('models/') ? m.name : `models/${m.name}`;
      try {
        const geminiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/${modelPath}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }]
            })
          }
        );

        const geminiData = await geminiRes.json();
        if (!geminiRes.ok) {
          lastError = geminiData?.error?.message || `HTTP ${geminiRes.status}`;
          continue;
        }

        const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const jsonMatch = rawText.match(/\{[\s\S]*\}/);
        const cleaned = (jsonMatch ? jsonMatch[0] : rawText)
          .replace(/^```json\s*/i, '')
          .replace(/```\s*$/i, '')
          .trim();

        const parsed = JSON.parse(cleaned);
        if (!parsed.title) {
          lastError = 'Could not extract recipe title';
          continue;
        }

        return res.status(200).json(parsed);
      } catch (err) {
        lastError = err.message || 'AI parse error';
      }
    }

    return res.status(500).json({ error: lastError });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'AI parse error' });
  }
}
