import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@sinclair/typebox";

const API_URL = "http://192.168.1.117:9931/v1/chat/completions";
const API_KEY = "local-bypass";
const MODEL_ID = "qwen4-35b";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.join(__dirname, "image-cache.json");

function loadDiskCache(): Map<string, string> {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, "utf-8"));
      if (parsed && typeof parsed === "object") {
        return new Map(Object.entries(parsed));
      }
    }
  } catch {}
  return new Map();
}

function saveDiskCache(cache: Map<string, string>): void {
  try {
    if (cache.size > 200) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
    fs.writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(cache), null, 2), "utf-8");
  } catch {}
}

const imageCache = loadDiskCache();

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/png";
}

function makeCacheKey(imageDataUrl: string, promptText: string): string {
  return crypto
    .createHash("sha256")
    .update(imageDataUrl)
    .update("||")
    .update(promptText || "")
    .digest("hex");
}

async function analyzeImageWithQwen(imageDataUrl: string, promptText: string): Promise<string> {
  const cacheKey = makeCacheKey(imageDataUrl, promptText);
  const cached = imageCache.get(cacheKey);
  if (cached) return cached;

  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL_ID,
      cache_prompt: false,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text:
                promptText ||
                "Подробно опиши содержимое изображения. Перепиши весь видимый текст, код, ошибки и элементы интерфейса максимально точно.",
            },
            {
              type: "image_url",
              image_url: { url: imageDataUrl },
            },
          ],
        },
      ],
      temperature: 0.2,
      max_tokens: 2048,
      stream: false,
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`HTTP ${response.status}: ${errText}`);
  }

  const data: any = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("Пустой ответ от модели при анализе изображения.");
  }

  imageCache.set(cacheKey, content);
  saveDiskCache(imageCache);
  return content;
}

export default function (pi: any) {
  pi.registerTool({
    name: "inspect_image",
    label: "Анализ изображения",
    description:
      "Анализирует изображение по локальному пути (скриншоты, фото, схемы) через Qwen4-35B и возвращает подробное текстовое описание.",
    parameters: Type.Object({
      image_path: Type.String({
        description: "Путь к локальному файлу изображения",
      }),
      question: Type.Optional(
        Type.String({
          description: "Конкретный вопрос по изображению (необязательно)",
        })
      ),
    }),
    async execute(_toolCallId: string, params: any) {
      const resolvedPath = path.resolve(params.image_path);
      if (!fs.existsSync(resolvedPath)) {
        throw new Error(`Файл изображения не найден: ${resolvedPath}`);
      }

      const fileBuffer = fs.readFileSync(resolvedPath);
      const mime = getMimeType(resolvedPath);
      const base64Url = `data:${mime};base64,${fileBuffer.toString("base64")}`;

      const description = await analyzeImageWithQwen(base64Url, params.question || "");

      return {
        content: [{ type: "text", text: description }],
        details: { image_path: resolvedPath },
      };
    },
  });
}
