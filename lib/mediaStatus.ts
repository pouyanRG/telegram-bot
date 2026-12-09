/**
 * پیام وضعیت تک‌نمونه‌ای برای تبدیل رسانه.
 * - پیام فقط یک بار ساخته می‌شود و بقیهٔ وضعیت‌ها همان را ویرایش می‌کنند
 * - ویرایش‌ها با هم ادغام می‌شوند (اگر تلگرام هنوز در حال اجرای قبلی باشد پیام اضافه نمی‌سازد)
 * - هر خطا در ویرایش، هرگز مسیر تبدیل را نمی‌شکند
 */
export type StatusChat = {
  send: (text: string) => Promise<number | undefined>;
  edit: (messageId: number, text: string) => Promise<void>;
};

export class MediaStatus {
  private messageId: number | undefined;
  private current = "";
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly chat: StatusChat, private readonly initialText: string) {}

  /** ساخت پیام وضعیت (یک بار)؛ خروجی: شناسهٔ پیام */
  async start(): Promise<void> {
    this.current = this.initialText;
    try {
      this.messageId = await this.chat.send(this.initialText);
    } catch (error) {
      console.warn("status message send failed:", error instanceof Error ? error.message : "unknown");
    }
  }

  /** جایگزینی متن وضعیت؛ اگر متن عوض نشده باشد کاری نمی‌کند */
  update(text: string): Promise<void> {
    if (this.closed || text === this.current) return Promise.resolve();
    this.current = text;
    return this.enqueue(text);
  }

  /** پایان کار: آخرین ویرایش + بستن پیام وضعیت */
  async finish(text: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (text !== this.current) {
      this.current = text;
      await this.enqueue(text);
    } else {
      await this.chain;
    }
  }

  get id() {
    return this.messageId;
  }

  private enqueue(text: string): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (!this.messageId) return;
      try {
        await this.chat.edit(this.messageId, text);
      } catch (error) {
        // «message is not modified» یا خطای شبکه: تبدیل ادامه می‌یابد
        const message = error instanceof Error ? error.message : "";
        if (!/not modified/i.test(message)) {
          console.warn("status message edit failed:", message || "unknown");
        }
      }
    });
    return this.chain;
  }
}
