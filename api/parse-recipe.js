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

  const trimmedSource = source.trim();
  let fetchedSnippet = '';
  const urlMatch = trimmedSource.match(/https?:\/\/\S+/i);

  if (urlMatch) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const pageRes = await fetch(urlMatch[0], {
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
          'Accept-Language': 'uk-UA,uk;q=0.9,en;q=0.8'
        },
        signal: controller.signal
      });
      if (pageRes.ok) {
        const html = await pageRes.text();
        const pageTitle = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() || '';
        const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]?.trim() || '';
        const ogDesc = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1]?.trim() || '';
        const metaDesc = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1]?.trim() || '';

        const parts = [pageTitle, ogTitle, ogDesc, metaDesc].filter(Boolean);
        if (parts.length) {
          fetchedSnippet = `\nДані зі сторінки:\n${[...new Set(parts)].join('\n')}`;
        }
      }
    } catch (_) {}
    clearTimeout(timer);
  }

  const hasEnoughText =
    trimmedSource.replace(/https?:\/\/\S+/gi, '').trim().length >= 15 ||
    fetchedSnippet.trim().length > 25;

  if (!hasEnoughText) {
    return res.status(400).json({
      error: 'Посилання не містить тексту рецепта. Скопіюйте опис/інгредієнти під відео і вставте сюди.'
    });
  }

  const prompt = `Ти кулінарний помічник із перекладу та структурування рецептів.
ОБОВ'ЯЗКОВО переклади весь рецепт на природну українську мову, незалежно від того, якою мовою написані вхідні дані (англійською, польською, німецькою, російською чи іншою).
Українською мовою мають бути: назва страви (title), опис (description), кожен інгредієнт (name і unit — наприклад: "г", "мл", "ст. л.", "ч. л.", "шт.", "зубч.") та кожен крок приготування (steps).
НЕ ВИГАДУЙ страву, інгредієнти чи кроки, яких немає у вхідних даних. Якщо у тексті немає чіткого рецепта, поверни JSON {"error": "У тексті недостатньо даних про рецепт"}.

Поверни ТІЛЬКИ валідний JSON без markdown-блоків \`\`\` і без зайвого тексту:
{
  "title": "Назва страви українською",
  "emoji": "🍲",
  "cook_time_min": 30,
  "base_servings": 2,
  "description": "Короткий опис українською",
  "ingredients": [
    { "name": "Назва продукту українською", "amount": "200", "unit": "г", "dept": "Бакалія" }
  ],
  "steps": [
    "Крок приготування українською"
  ]
}
dept обирай строго з: "Овочі та фрукти", "М’ясо та ковбаси", "Молочне та яйця", "Бакалія", "Спеції та соуси", "Інше".

Вхідні дані:
${trimmedSource}${fetchedSnippet}`;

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
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.1 }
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
        if (parsed?.error) {
          return res.status(400).json({ error: String(parsed.error) });
        }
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
