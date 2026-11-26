# agent-dashboard — Tasarım

Tarih: 2026-11-26 · Durum: onay bekliyor (builder check yapıldı)
Görsel referans (onaylı): `referans/mockup.html`

## 1. Amaç ve neden

Samet geliştirme yaparken Claude Code'a alt ajan olarak bazen agy (Antigravity CLI / Gemini), bazen Codex, bazen ikisini birden veriyor. Şu an:

- agy ve Codex kota limitleri ilgili uygulama açılmadan görülemiyor.
- Claude'un açtığı alt ajanların ne yaptığı, ne kadar token harcadığı, bitip bitmediği görülemiyor.

İstenen: yerelde çalışan, **anlık** güncellenen bir web dashboard. Tek kullanıcı (Samet), tek makine (Windows 11).

Başarı ölçütü: Bir alt ajan çalışırken dashboard'u açıp kartında durumunu, adımını ve token'ını 1–2 saniye gecikmeyle görmek; limitleri tek bakışta görmek; ajan bitince/hata verince sesle haberdar olmak.

## 2. Hedefler

1. **Limitler** (üstte, sıra: Claude, Codex, agy)
   - Claude: 5 saat + haftalık kullanım yüzdesi.
   - Codex: 5 saat + haftalık yüzde ve sıfırlanma süresi.
   - agy: Gemini 5 saat + Gemini haftalık + Argon haftalık (Argon agy kartının içinde).
2. **Oturumlar (sol sidebar)**: aktif Claude/Codex/agy ana oturumları, çalışma alanına (cwd'nin üst klasörü, ör. `~\Desktop\projects`, `~\Desktop`) göre gruplu, katlanabilir. Altında "Bugün kapanan".
3. **Tüm oturumlar görünümü**: alt ajanlar değil, açık oturumlar kart olarak (çalışma alanına göre gruplu). Kartta: maskot, proje, model, alt ajan durum sayıları, bağlam %, başlangıç, toplam giriş token. Karta tıklayınca o oturumun sayfası.
4. **Oturum sayfası**: başlık (model, başlangıç, bağlam %, "Ana oturumu aç ›"), durum sekmeleri (Çalışan/Takılan/Biten/Hatalı/Tümü), alt ajan kartları.
5. **Alt ajan kartı**: sağlayıcı maskotu, sağlayıcı · model, görev, durum, o anki adım, giriş/çıkış/önbellek token, süre, adım sayısı, `± N dosya +a -d` diff çipi. Arka plan durum rengine göre hafif tonlu (çalışıyor yeşil, bitti açık mavi, hata kırmızı, takıldı turuncu).
6. **Terminal modal** (karta tıklayınca): mac tarzı pencere, **salt okunur**, sekmeler "Konuşma | Değişiklikler (N)". Konuşma canlı akar. Boyutlandırılabilir (köşeden sürükle; sarı = varsayılan boyut, yeşil = tam ekran; boyut localStorage'da).
7. **Takılma tespiti**: çalışan ajandan X dakika (varsayılan 5) yeni satır gelmezse "takıldı?".
8. **Diff görünümü**: ajanın değiştirdiği dosyalar ve unified diff.
9. **Token kullanımı**: son 7 gün, sağlayıcı bazında yığılı bar; Ayarlar → Veri → "Token kullanımı ›" ile açılan ayrı pencerede. Hover tooltip + tablo görünümü.
10. **Sesli uyarılar** (Windows bildirimi yok): ajan bitti / hata / takıldı / limit eşiği. WebAudio ile kısa ton. Ayarlar'dan ana anahtar, ses düzeyi, olay başına aç/kapa.
11. **Mini mod** (`M`): limitler + çalışan/takılan/hatalı sayıları; Document Picture-in-Picture ile her zaman üstte duran küçük pencere.
12. **Ayarlar** (`,`): ses, eşikler (takılma dk, limit %), agy sorgu aralığı, "yalnızca ajan çalışırken sorgula", token kullanımı girişi.

## 3. Hedef olmayanlar

- Ajana mesaj yazmak, ajanı durdurmak/başlatmak. Dashboard yalnızca okur; değişiklik gerekirse Samet Claude'a söyler.
- Çok kullanıcı, uzaktan erişim, kimlik doğrulama (yalnızca `127.0.0.1`).
- Windows bildirimleri.
- İlk sürümde masaüstü uygulaması (Tauri). Arayüz ileride taşınabilir olacak şekilde yazılır.

## 4. Anti-hedefler (çalışsa bile başarısızlık sayılır)

- Gecikmeli veri: periyodik "her 30 sn yenile" yaklaşımı. Değişiklik ≤ 1–2 sn içinde ekranda olmalı.
- Dashboard'un kendisinin fark edilir kota harcaması (agy `/usage` dışında hiçbir sağlayıcıya istek atmamalı).
- Uydurma veri: kaynağı olmayan bir değer gösterilmez; bilinmiyorsa "—" ve neden (ör. "kaynak yok").
- Kullanıcı dosyalarına yazmak (tek istisna: bölüm 6.1'deki statusline köprüsü, açık onayla).

## 5. Yaklaşımlar

| Yaklaşım | Artı | Eksi |
|---|---|---|
| **A. Node + TypeScript sunucu, React (Vite) arayüz** — **seçildi** | Dosya izleme + WebSocket doğal; tek dil; `npm start`; hızlı çıkar | Mini mod yalnızca Chromium tarayıcılarda gerçek "her zaman üstte" |
| B. Tauri masaüstü (Rust) | Gerçek pencere, tepsi, kesin always-on-top | Rust + paketleme işi uzatır; ilk sürüm için fazla |
| C. Python FastAPI + aynı arayüz | Samet'in yığınında; SQLite kolay | İki dil; A'ya göre avantajı yok |

Samet A'yı seçti (2026-11-26). Gerekçe: anlık veri için en doğal yol, en hızlı çıkış; B'ye ileride geçiş kapısı açık kalır.

## 6. Veri kaynakları (doğrulama durumu)

Hepsi salt okunur. SQLite dosyaları `mode=ro` ile açılır (uygulama yazarken kilit çakışması olmamalı).

### 6.1 Claude

- **Aktif oturumlar (doğrulandı):** `~/.claude/sessions/<pid>.json` → `sessionId`, `cwd`, `startedAt`, `status` (`busy`/`idle`), `updatedAt`, `name`, `kind`. Dosya yok olunca oturum kapanmış sayılır (ayrıca pid canlı mı kontrolü).
- **Konuşma:** `~/.claude/projects/<kodlanmış-cwd>/<sessionId>.jsonl` (doğrulandı: dosyalar var). Asistan mesajlarındaki `message.usage` alanından token — alan adları builder tarafından örnek dosyada doğrulanmalı.
- **Claude alt ajanları (doğrulandı):** `~/.claude/projects/<cwd>/<sessionId>/subagents/agent-<id>.jsonl` + `agent-<id>.meta.json` (`agentType`, `description`, `model`, `finished`, `toolUseId`). Ana oturuma bağ: klasör yapısı.
- **Limit yüzdeleri (doğrulandı, köprü gerekli):** Claude Code statusline komutuna stdin ile gelen JSON'da `rate_limits.five_hour.used_percentage`, `rate_limits.seven_day.used_percentage` ve `context_window.used_percentage` var (`~/.claude/statusline.ps1` bunları zaten okuyor; `refreshInterval: 1`). Diskte başka kaynak bulunamadı.
  - Köprü: `statusline.ps1` başına, ham stdin'i `~/.claude/agent-dashboard/statusline/<session_id>.json` dosyasına yazan birkaç satır eklenir. Sunucu bu klasörü izler; en yeni dosya limit kaynağıdır, her dosya o oturumun bağlam %'sidir.
  - Bu, kullanıcı dosyasına yazma istisnasıdır. Samet onayladı (2026-11-26) ama işin bitince dosyanın eski haline dönmesini istedi. Karar: köprü **yalnızca dashboard çalışırken** dosyada durur.
    - Sunucu açılırken `statusline.ps1`'in yedeğini alır (`agent-dashboard/data/statusline.ps1.bak`) ve başına `# >>> agent-dashboard` … `# <<< agent-dashboard` işaretli birkaç satır ekler.
    - Sunucu kapanırken (normal çıkış, Ctrl+C, SIGTERM) işaretli bloğu siler; dosya bayt bayt orijinaline döner (yedekle karşılaştırılarak doğrulanır).
    - Çökme sonrası blok dosyada kalabilir; zararsızdır (yalnızca küçük bir JSON dosyası yazar). Sunucu bir sonraki açılış/kapanışta bloğu temizler. Ayrıca elle `npm run unbridge` komutu bloğu siler.
    - Geliştirme sırasında eklenen her şey iş bitince geri alınır; geliştirme sonunda dosya orijinal haliyle yedekle karşılaştırılır.
  - Sıfırlanma zamanı (`resets_at` benzeri) alanının bu JSON'da olup olmadığı **doğrulanmadı**. Yoksa kartta süre gösterilmez.
  - Hiç aktif Claude oturumu yoksa son bilinen değer "son güncelleme: X dk önce" ile gösterilir.

### 6.2 Codex

- **Limit + token (doğrulandı):** `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` → `token_count` olayları: `rate_limits.primary` (5 saat, `window_minutes:300`), `secondary` (haftalık, `10080`), `used_percent`, `resets_at`; `total_token_usage` (`input_tokens`, `cached_input_tokens`, `output_tokens`, `reasoning_output_tokens`, `total_tokens`). Kota harcamaz.
- **Oturum bilgisi (doğrulandı):** ilk satır `session_meta`: `session_id`, `cwd`, `timestamp`, `originator` (`codex_exec` = alt ajan), `source` (`exec`).
- **Ana oturuma bağ (doğrulandı):** Claude transcript'inde `codex exec` Bash çağrısının sonucunda `session id: <uuid>` satırı geçiyor → kesin eşleşme. Arka planda çalıştırılıp çıktı henüz yoksa geçici eşleşme: aynı `cwd` + Bash çağrısı zamanına en yakın `session_meta.timestamp`.

### 6.3 agy (Antigravity CLI)

- **Konuşmalar (doğrulandı):** `~/.gemini/antigravity-cli/conversations/<cascade_id>.db` (SQLite). Tablolar: `steps` (adımlar, `status`, `step_type`, protobuf blob'lar), `gen_metadata` (her model çağrısı), `trajectory_metadata_blob`, `executor_metadata`.
- **Çalışma alanı (doğrulandı):** `trajectory_metadata_blob` içinde `file:///C:/...` yolu.
- **Model (doğrulandı):** `gen_metadata` protobuf'unda model adı (ör. `gemini-4-hydrogen`, `Gemini 4 Hydrogen (XHigh)`).
- **Token (büyük olasılıkla, alan anlamları doğrulanmadı):** `gen_metadata` protobuf'unda `.1.4` altında sayısal alanlar: örnek `2:3520`, `3:244`, `5:173649`, `9:70`, `10:174`. Tahmin: 2 = giriş, 3 = çıkış, 5 = önbellek. Builder bunu birkaç konuşmayı agy'nin kendi gösterdiği değerlerle karşılaştırarak doğrulamalı; doğrulanamazsa token "—" gösterilir.
- **Protobuf şeması yok:** ham varint/length-delimited çözücü ile alan numarasına göre okunur. Format agy güncellemesiyle değişebilir; okuyucu hataya dayanıklı olmalı (çözülemeyen alan → "—", çökme yok).
- **Limit:** yalnızca `agy -p "/usage"` ile; her çağrı ≈ %0.06 5 saatlik kota harcar. Varsayılan: 2 dk'da bir, yalnızca bir agy ajanı çalışırken; ayrıca elle "yenile" butonu. Çıktı formatı builder tarafından örnek çalıştırmayla belirlenmeli (dashboard testleri sırasında gereksiz çağrı yapılmamalı; çıktı bir kez kaydedilip fixture yapılır).
- **Ana oturuma bağ (doğrulanmadı):** `agy -p` çıktısında konuşma kimliği geçip geçmediği bilinmiyor. Geçici eşleşme: Claude Bash çağrısındaki `agy` komutu + aynı çalışma alanı + en yakın oluşturma zamanı. `history.jsonl` satırlarında `workspace` ve `conversationId` var (doğrulandı), eşleştirmede kullanılabilir.

### 6.4 Diff

Kaynak: ajan transcript'lerindeki dosya düzenleme araç çağrıları (Claude `Edit`/`Write`, Codex `apply_patch`, agy düzenleme adımları). Git kullanılmaz (çalışma alanı repo olmayabilir). Format ayrıntısı builder'a bırakıldı; çıkarılamayan sağlayıcıda sekme "değişiklik bilgisi yok" der.

## 7. Mimari

```
[~/.claude, ~/.codex, ~/.gemini]  --fs watch-->  Node sunucu (127.0.0.1:4317)
                                                   ├─ okuyucular (claude / codex / agy)
                                                   ├─ bellek içi durum (oturumlar, ajanlar, limitler)
                                                   ├─ takılma zamanlayıcısı
                                                   ├─ agy /usage zamanlayıcısı
                                                   └─ WebSocket: ilk anlık görüntü + değişiklik olayları
                                                                │
                                                     React arayüz (Vite build, aynı sunucudan servis)
```

- Dosya izleme: `chokidar` (Windows'ta `fs.watch` güvenilmezliği nedeniyle). JSONL dosyaları kuyruktan okunur (son okunan bayt konumu tutulur), tüm dosya her seferinde baştan okunmaz.
- agy SQLite: dosya değişince `mode=ro` ile yeniden sorgulanır, yalnızca yeni `idx` satırları.
- WebSocket mesajları: bağlanınca tam durum, sonra artımlı güncellemeler. Terminal modal açıkken o ajanın konuşma satırları ayrıca akıtılır (abonelik).
- Olaylar (bitti/hata/takıldı/limit) sunucuda üretilir, istemci ses ve toast'ı ayarlara göre gösterir.
- Kalıcı veri: 7 günlük token grafiği için transcript'lerden hesaplanır; gerekirse küçük bir yerel önbellek (`agent-dashboard/data/`).
- Ayarlar: istemci tarafı (`localStorage`, try/catch). Sunucuyu etkileyen ayarlar (agy sorgu aralığı, takılma süresi) WebSocket ile sunucuya iletilir ve sunucu tarafında bir JSON dosyasında tutulur.

## 8. Arayüz kararları (mockup'tan)

- Koyu tema, Inter + JetBrains Mono.
- Renkler: Claude `#d97757`, Codex `#6d8cff`, agy krem `#e6d3a8`. Durum: çalışıyor `#22c55e`, bitti `#38bdf8`, hata `#f04c5c`, takıldı `#f5a524`.
- Grafik yığın sırası (alttan): Claude → Codex → agy (CVD doğrulandı; krem turuncuya komşu değil).
- Maskotlar: piksel ızgara SVG. Claude = Clawd (bacaklı). Codex ve agy ayaksız, Clawd gibi duran bloklar (Codex anten + ekran yüz; agy astronot kask).
- Klavye: `M` mini mod, `,` ayarlar, `Esc` kapat.

## 9. Kısıtlar

- Windows 11, Node LTS. Yalnızca `127.0.0.1`'e bind.
- Dashboard hiçbir sağlayıcıya ağ isteği atmaz (agy `/usage` CLI çağrısı hariç).
- Kişisel veri dışarı gönderilmez.
- Commit mesajlarında AI attribution yok.

## 10. Builder'a bırakılanlar

- Klasör yapısı, paket seçimleri (chokidar, ws, better-sqlite3 vb.), test çatısı.
- JSONL/protobuf alan eşlemelerinin örnek dosyalarla kesinleştirilmesi (6.1 usage, 6.3 token, 6.4 diff).
- Oturumun "kapandı" sayılma kuralının ayrıntısı (pid kontrolü, son değişiklik zamanı).
- agy `/usage` çıktısının ayrıştırılması.

## 10a. Netleştirilenler (builder check sonrası, Claude'un kararları — Samet kontrol edecek)

- **Bağımsız Codex/agy oturumları:** Claude dışında doğrudan açılan `codex` / `agy` oturumları da sidebar'da ana oturum olarak görünür (Samet'in "2 Claude + 1 Codex oturumu" örneği). Ana oturumlar sağlayıcı tiplidir. `originator: codex_exec` ve bir Claude oturumuyla eşleşen Codex/agy kayıtları alt ajan sayılır; diğer Codex/agy kayıtları ana oturumdur.
- **Aktiflik (Codex/agy):** pid dosyası olmadığı için dosya değişim zamanı kullanılır: son 10 dk içinde yazılmışsa aktif. Sonra "Bugün kapanan"a düşer.
- **Eşleşmeyen alt ajan:** gizlenmez; ilgili çalışma alanı grubunda "Eşleşmeyen" sanal oturumu altında gösterilir. Geçici (sezgisel) eşleşmeler kartta küçük "≈ eşleşme" işaretiyle belirtilir.
- **Durum makinesi:** son olaydan çıkarılır. Biten = sağlayıcının son/final mesajı (Claude `meta.finished`, Codex son `task_complete`/final mesaj benzeri olay, agy son adımın tamamlanmış durumu); Hatalı = hata olayı/hata adımı veya süreç sonlanıp final mesaj yok. Takıldı = çalışıyor ve X dk yeni satır yok; bir araç çağrısı açıkken (sonucu gelmemiş) de aynı kural uygulanır ama kartta "uzun araç çağrısı" notu gösterilir. Alan adları örnek dosyalarla kesinleştirilir.
- **Konuşma görünümü:** kullanıcı/asistan mesajları, araç çağrıları ve araç çıktıları gösterilir; thinking gösterilmez. 40 satırı aşan araç çıktısı katlanır ("devamını göster"). Açılışta son 500 olay yüklenir, yukarı kaydırınca daha eskisi istenir.
- **Başlangıç taraması:** son 7 günün dosyaları taranır; 7 günlük grafik için günlük toplamlar `data/daily-tokens.json` önbelleğinde tutulur (v1'de var), yalnızca değişen dosyalar yeniden hesaplanır. "Bugün kapanan" bugün değişmiş ama aktif olmayan transcript'lerden türetilir.
- **Token tanımı:** Giriş = önbellek dışı giriş; Önbellek = önbellekten okunan; Çıkış = çıkış + reasoning. Codex `input_tokens - cached_input_tokens` ile normalize edilir. Grafik toplamı giriş + çıkış (önbellek hariç), sağlayıcı başına. Oturum kartındaki toplam, alt ajanlar hariç ana oturumundur; alt ajanlar kendi kartlarında.
- **Çalıştırma:** elle `npm start`; sabit port 4317, doluysa açık hata mesajıyla çıkar. Otomatik başlatma v1'de yok.
- **agy /usage:** herhangi bir oturumda çalışan agy ajanı varsa sorgulanır; aralık en az 1 dk (ayar bunun altına inemez); 30 sn zaman aşımı; hata olursa son değer "son başarılı: X dk önce" ile kalır.
- **Görsel sadakat:** mockup'taki layout, CSS, renkler ve piksel maskotlar birebir taşınır; mockup'taki veri sahtedir, davranışı bu belge tanımlar.

## 11. Açık riskler

- agy protobuf alanları belgesiz; güncellemeyle bozulabilir.
- Claude limitleri statusline köprüsüne bağlı; Claude Code statusline JSON'u değişirse etkilenir.
- agy alt ajanının ana oturuma eşleştirilmesi sezgisel (zaman + çalışma alanı); aynı anda aynı klasörde iki agy ajanı açılırsa yanlış eşleşebilir.
