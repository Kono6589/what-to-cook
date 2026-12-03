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
    return res.status(400).json({ error: 'Не знайдено GEMINI_API_KEY на Vercel' });
  }

  const { source } = req.body || {};
  if (!source || typeof source !== 'string' || !source.trim()) {
    return res.status(400).json({ error: 'Порожній текст або посилання' });
  }

  let fetchedSnippet = '';
  const urlMatch = source.trim().match(/https?:\/\/\S+/i);
  if (urlMatch) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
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
          fetchedSnippet = `\nМетадані сторінки:\nTitle: ${ogTitle}\nDescription: ${ogDesc}`;
        }
      }
    } catch (_) {}
    clearTimeout(timer);
  }

  const prompt = `Ти кулінарний помічник. Сформуй рецепт українською мовою у вигляді чистого JSON без markdown-блоків:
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
    "Крок 1",
    "Крок 2"
  ]
}
dept має бути одним із: "Овочі та фрукти", "М’ясо та ковбаси", "Молочне та яйця", "Бакалія", "Спеції та соуси", "Інше". Якщо за посиланням немає повного тексту рецепта, склади базовий рецепт за назвою чи описом.

Вхідні дані:
${source.trim()}${fetchedSnippet}`;

  try {
    const listRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
    );
    const listData = await listRes.json();

    if (!listRes.ok) {
      return res.status(400).json({
        error: `ListModels: ${listData?.error?.message || listRes.status}`
      });
    }

    const models = Array.isArray(listData.models) ? listData.models : [];
    const usable = models.filter(
      m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent')
    );

    // Беремо доступні моделі у зручному порядку (flash спочатку)
    const candidates = [
      ...usable.filter(m => /flash/i.test(m.name)),
      ...usable.filter(m => !/flash/i.test(m.name))
    ];

    if (!candidates.length) {
      return res.status(400).json({ error: 'Для ключа немає моделей із generateContent' });
    }

    const errors = [];

    for (const m of candidates.slice(0, 4)) {
      const modelName = m.name.replace(/^models\//, '');
      const genRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }]
          })
        }
      );

      const genData = await genRes.json();
      if (!genRes.ok) {
        errors.push(`${modelName}: ${genData?.error?.message || genRes.status}`);
        continue;
      }

      const rawText = genData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const match = rawText.match(/\{[\s\S]*\}/);
      const jsonStr = (match ? match[0] : rawText)
        .replace(/^```json\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();

      try {
        const parsed = JSON.parse(jsonStr);
        if (parsed && parsed.title) {
          return res.status(200).json({
            title: String(parsed.title),
            emoji: parsed.emoji ? String(parsed.emoji) : '🍲',
            cook_time_min: Number(parsed.cook_time_min) || 30,
            base_servings: Number(parsed.base_servings) || 2,
            description: parsed.description ? String(parsed.description) : '',
            ingredients: Array.isArray(parsed.ingredients) ? parsed.ingredients : [],
            steps: Array.isArray(parsed.steps) ? parsed.steps : []
          });
        }
        errors.push(`${modelName}: порожній title`);
      } catch (parseErr) {
        errors.push(`${modelName}: невалідний JSON (${parseErr.message})`);
      }
    }

    return res.status(400).json({
      error: errors.join(' | ') || 'Не вдалося розпізнати рецепт'
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Помилка сервера' });
  }
}
