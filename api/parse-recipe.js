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

  const prompt = `Ти помічник кулінарного додатка. Перетвори вхідний текст або посилання на рецепт українською мовою у валідний JSON без markdown-блоків.
Поверни об'єкт строго такої структури:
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
    // 1. Отримуємо список моделей, доступних для ключа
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

    // Пріоритет: спочатку flash-моделі, потім будь-яка доступна generateContent-модель
    const preferred =
      supported.find(m => /flash/i.test(m.name)) ||
      supported[0];

    if (!preferred?.name) {
      return res.status(404).json({ error: 'No Gemini model with generateContent found for this API key' });
    }

    const modelPath = preferred.name.startsWith('models/') ? preferred.name : `models/${preferred.name}`;

    // 2. Викликаємо знайдену модель
    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/${modelPath}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: 'application/json'
          }
        })
      }
    );

    const geminiData = await geminiRes.json();
    if (!geminiRes.ok) {
      return res.status(geminiRes.status).json({
        error: geminiData?.error?.message || 'Gemini API request failed'
      });
    }

    const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    const parsed = JSON.parse(cleaned);

    if (!parsed.title) {
      return res.status(422).json({ error: 'Could not extract recipe title' });
    }

    return res.status(200).json(parsed);
  } catch (err) {
    return res.status(500).json({ error: err.message || 'AI parse error' });
  }
}
