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
    return res.status(500).json({ error: 'Не додано GEMINI_API_KEY на Vercel' });
  }

  const { source } = req.body || {};
  if (!source || typeof source !== 'string' || !source.trim()) {
    return res.status(400).json({ error: 'Порожнє поле вводу' });
  }

  let fetchedSnippet = '';
  const urlMatch = source.trim().match(/https?:\/\/\S+/i);
  if (urlMatch) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const pageRes = await fetch(urlMatch[0], {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: controller.signal
      });
      if (pageRes.ok) {
        const html = await pageRes.text();
        const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
        const ogDesc = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
        if (ogTitle || ogDesc) {
          fetchedSnippet = `\nДані зі сторінки:\nTitle: ${ogTitle}\nDescription: ${ogDesc}`;
        }
      }
    } catch (_) {}
    clearTimeout(timer);
  }

  const prompt = `Ти помічник кулінарного додатка. Перетвори текст або посилання на рецепт українською мовою.
Поверни ТІЛЬКИ валідний JSON без markdown-блоків \`\`\` і без зайвого тексту:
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
Для поля dept обирай з: "Овочі та фрукти", "М’ясо та ковбаси", "Молочне та яйця", "Бакалія", "Спеції та соуси", "Інше". Якщо за посиланням немає повного тексту рецепта, склади найімовірніший базовий рецепт за назвою чи описом.

Вхідні дані:
${source.trim()}${fetchedSnippet}`;

  async function callModel(modelName) {
    const cleanModel = modelName.replace(/^models\//, '');
    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent?key=${encodeURIComponent(apiKey)}`,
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
      throw new Error(geminiData?.error?.message || `Gemini HTTP ${geminiRes.status}`);
    }

    const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    const cleaned = (jsonMatch ? jsonMatch[0] : rawText)
      .replace(/^```json\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();

    const parsed = JSON.parse(cleaned);
    if (!parsed.title) {
      throw new Error('ШІ не повернув назву страви');
    }
    return parsed;
  }

  try {
    try {
      const parsed = await callModel('gemini-3.8-flash');
      return res.status(200).json(parsed);
    } catch (_) {
      const listRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
      );
      const listData = await listRes.json();
      const models = Array.isArray(listData.models) ? listData.models : [];
      const fallbackModel = models.find(
        m => Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent') &&
          /flash/i.test(m.name)
      );
      if (!fallbackModel?.name) {
        throw new Error('Не знайдено доступної моделі Gemini');
      }
      const parsed = await callModel(fallbackModel.name);
      return res.status(200).json(parsed);
    }
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Помилка розбору відповіді ШІ' });
  }
}
