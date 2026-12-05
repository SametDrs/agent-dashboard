# agent-dashboard v2 — Tasarım

Tarih: 2026-11-30 · Durum: onaylandı (2026-11-30)
Önceki sürüm: `2026-11-26-agent-dashboard-design.md` (v1, salt okunur web dashboard)
Görsel referans: v1 `referans/mockup.html` (renkler, fontlar, maskot dili), düzen taslakları `.superpowers/brainstorm/729-1796001635/content/layout.html`

## 1. Amaç ve neden

Samet geliştirme yaparken Claude Code, Codex ve Antigravity (agy) arasında geziniyor; birini ana ajan yapıp diğerlerine alt ajan olarak iş veriyor. Bugün bunun için üç ayrı terminal, v1 dashboard (yalnızca izler) ve kafasında tuttuğu bir yönlendirme tablosu var.

İstenen: üç sağlayıcıyı **tek bir masaüstü uygulamasından kullanmak**. Mesaj yazmak, onay vermek, yeni oturum açmak, sağlayıcı/model/efor seçmek, oturumdaki alt ajanları (hangi sağlayıcı olursa olsun) görmek, diff'leri görmek, tüm limitleri görmek. Alt ajan görünümü oyunlaştırılmış, içinde vakit geçirilip düzenlenebilen 2D piksel bir ofis olarak da sunulur.

VS Code eklentisi **değil**; bağımsız masaüstü uygulaması.

Başarı ölçütü: Samet bir günlük çalışmayı terminal açmadan bu uygulamadan yürütebilmeli: oturum açar, mesaj yazar, onayları uygulamadan verir, ana ajanın açtığı alt ajanları ofiste/listede canlı görür ve onlara müdahale eder, limitleri tek bakışta görür, gerekirse konuşmayı başka sağlayıcıya devreder.

İkinci başarı ölçütü: uygulama **MIT lisansıyla açık kaynak** yayınlanır. Başka bir geliştirici temiz bir Windows makinesinde kurulum dosyasını tek tıkla kurup çalıştırabilmeli ve ilk açılış sihirbazını geçip kendi CLI'larıyla aynı işleri yapabilmeli; isteyen kaynaktan derleyebilmeli.

Öncelik: **kalite, geliştirme hızından önce gelir** (Samet'in açık beyanı).

## 2. Hedefler

1. **Oturum kontrolü (üç sağlayıcı):** uygulamadan yeni oturum başlatma; mesaj yazma; araç onaylarını (izin ver / reddet) uygulamadan verme; çalışan turu durdurma; sağlayıcı, model ve efor seçimi.
2. **Kontrol modeli A:** yalnızca uygulamanın başlattığı oturumlar kontrol edilir. Başka yerde (terminal, IDE) açılmış oturumlar v1'deki gibi salt okunur görünür.
3. **Çalışma alanı + sağlayıcı sekmeleri:** her çalışma alanında (proje klasörü) her sağlayıcının kendi yerel oturumu ayrı bir sekmedir. Sekmeler arasında serbestçe gezilir.
4. **Devret:** "X'e devret" butonu, hedef sağlayıcıda yeni oturum açar ve mevcut konuşmanın özetini ilk mesaj olarak verir.
5. **Alt ajanlar:** o anki oturumun alt ajan ağacı, sağlayıcıdan bağımsız. Uygulamanın açtığı alt ajanlar kontrol edilebilir; diğerleri salt okunur.
6. **Diff:** oturumun ve alt ajanların değiştirdiği dosyalar, unified diff.
7. **Limits** for enabled providers stay visible in a compact sidebar block in every layout (v1 sources).
8. **Düzen:** paneller (Sohbet, Ofis, Diff, Alt ajanlar, Limitler, Terminal) sürükle-bırak ile taşınır, bölünür, sekme olarak birleşir, kapatılır. Hazır şablonlar: **Karma (varsayılan)** — solda sohbet, sağ üstte ofis, sağ altta diff; **Ofis** — tam ekran ofis, masaya/karaktere tıklayınca yandan sohbet/terminal/diff çekmecesi; **Sade** — ofis yok, sohbet + v1 tarzı alt ajan listesi. Kullanıcı kendi düzenini isimle kaydeder; uygulama son düzeni hatırlar.
9. **Ofis:** ajanları canlı gösteren 2D piksel sahne **ve** düzenleyici: mobilya yerleştirme/taşıma, zemin/duvar, karakter seçimi. İçinde vakit geçirilip düzenlenecek bir yer.
10. **Roller:** kullanıcının uygulamadan düzenleyebildiği, sağlayıcıdan bağımsız sabit roller (isim, sağlayıcı, model, efor, talimatlar, izinli araçlar, karakter görünümü, ofisteki masa). Hem Samet hem ana ajan iş için rol seçebilir.
11. **Ajanlara araç seti (MCP):** uygulama ana ajana bir MCP sunucusu sunar: `spawn_agent(role, task)`, `list_roles`, `send_to_agent`, (ve durum sorgulama). Ana ajanın açtığı alt ajan böylece uygulamanın kontrollü oturumu olur: ofiste belirir, onayı uygulamaya gelir, diff'i görünür.
12. **Alt ajan açma onayı:** üç mod, Ayarlar'dan seçilir: **onaysız (varsayılan)**, **her zaman onaylı**, **eşikli** (pahalı model/efor eşiğini aşınca onay ister).
13. **Terminal paneli:** gerçek PTY terminal (çalışma alanı klasöründe kabuk).
14. **Kaldığı yerden devam:** uygulama kapanıp açılınca kontrollü oturumlar kontrollü olarak sürer (§9a.3); salt okunura düşmek kabul edilmez.

## 3. Hedef olmayanlar

- VS Code / IDE eklentisi.
- Başka yerde açılmış oturumları kontrol etmek (salt okunur kalır; kontrol modeli A).
- IDE'leri yamalamak, süreçlerden token kazımak (agent-board'un kırılgan yolları) — yalnızca CLI'ların resmi programatik modları.
- Bir makinede çok kullanıcı, uzaktan erişim, bulut senkronu (uygulamayı farklı kişiler kendi makinelerine kurar; her kurulum tek kullanıcılıdır).
- macOS/Linux desteği ilk sürümde (Windows 11 öncelikli; kod taşınabilirliği engellenmez).
- pixel-agents'ın karakter/çizim varlıklarını kullanmak (JIK-A-4 Metro City tabanlı; lisans uygun değil).

## 4. Anti-hedefler (çalışsa bile başarısızlık sayılır)

- **Kaybolan onay:** bir onay isteğinin ekrana gelmemesi, geç gelmesi ya da panel kapalı diye görünmemesi. Bekleyen onay her düzende görünür olmalı.
- **Yetim süreçler:** uygulama kapanınca veya çökünce arkada `claude`/`codex`/`agy` süreçlerinin kalması.
- **Fark edilmeyen kota harcaması:** uygulamanın kendisinin ya da onaysız açılan alt ajanların kullanıcı görmeden kota yakması. Açılan her alt ajan ofiste/listede ve limit çubuğunda anında görünür.
- **Ofisin işi engellemesi:** ofis sohbetten, onaydan ya da performanstan pay almamalı; kapatılabilir, gizliyken çizim döngüsü durur.
- **Uydurma veri:** kaynağı olmayan değer gösterilmez (v1 kuralı: "—" + neden).
- **Kullanıcı dosyalarına izinsiz yazmak:** v1 statusline köprüsü kuralı geçerli (bayt-özdeş geri yükleme). CLI'ların global config dosyaları değiştirilmez; MCP ve ayarlar oturum başına komut satırı/ortam ile verilir.
- **Yalnızca Samet'in makinesinde çalışması:** koda gömülü kişisel yol, betik ya da araç varsayımı; temiz bir Windows makinesinde kurulum dosyasıyla kurulup sihirbazı geçen biri uygulamayı kullanamıyorsa başarısızlıktır.
- **Uygulamanın terminalden ağır hissettirmesi:** mesaj gönderme ve akış gecikmesi doğrudan CLI kullanımından belirgin şekilde kötü olmamalı.

## 5. Yaklaşımlar

### 5.1 Masaüstü kabuğu ve dil — **seçilen: Electron + TypeScript**

| Seçenek | Artı | Eksi | Karar |
|---|---|---|---|
| **Electron + TS arka uç + React** | Tüm kontrol protokollerinin TS desteği birinci sınıf (MCP TS SDK, ACP TS SDK, `codex app-server generate-ts`, Claude NDJSON); `node-pty` (VS Code'un ConPTY katmanı); v1 okuyucuları, 201 test ve React arayüzü taşınır; CLI protokol değişikliklerine hızlı uyum | Boşta ~200–350 MB RAM (tahmin), ~150 MB paket; native modül (node-pty) Electron ABI'sine göre derlenmeli; Job Object için ek katman | **Seçildi** |
| Tauri 2 + Rust arka uç | Düşük RAM ve boyut, Rust'ta Job Object, derleme anı güvenliği | WebView2 de Chromium olduğundan RAM kazancı ~100–200 MB ile sınırlı; crates.io `codex-app-server-protocol` bayat (0.63 / Codex 0.172), ACP crate'i bir ayda 3.6→5.6, `portable-pty` son crates.io sürümü 2025-02; protokol kırılmalarında derle-düzelt döngüsü | Elendi |
| Tauri 2 + Node sidecar | Pencere hafif | İki çalışma zamanı, ek IPC sıçraması, sidecar paketleme ve yetim süreç sorunları; Node yine çalıştığı için RAM kazancı yok | Elendi |

Karar süreci: iki bağımsız görüş (Opus, Gemini Neon xhigh) birbirinden habersiz Electron + TS önerdi; Samet kalite önceliğiyle değerlendirip onayladı. Kararı değiştirecek koşul: makinede ciddi RAM baskısı (ölçülerek doğrulanırsa).

### 5.2 Kontrol protokolü — **seçilen: sağlayıcı başına yerel protokol, ortak arayüz arkasında**

| Seçenek | Karar |
|---|---|
| **Yerel protokoller**: Claude `claude -p --input-format stream-json --output-format stream-json --permission-prompts host`; Codex `codex app-server` (JSON-RPC, stdio); agy `agy acp` (Agent Client Protocol, stdio). Hepsi uygulamanın kendi `ProviderAdapter` arayüzünün arkasında. | **Seçildi** — her sağlayıcının tüm özellikleri (efor, model, limit verisi, onay ayrıntısı) erişilebilir |
| Üçü için ACP (Claude ve Codex için `agentclientprotocol` org'undaki adaptörler: `claude-agent-acp`, `codex-acp`) | Elendi (şimdilik) — ek bir ara katman, efor/limit gibi özelliklerde geride kalma riski. Ortak arayüz ACP kavramlarına (oturum, mesaj, araç çağrısı, onay, diff) benzetilir; adaptörler olgunlaşırsa geçiş kolay olur |
| IDE yamalama / token kazıma (agent-board yolu) | Elendi — kırılgan, kontrol modeli A ile gereksiz |

## 6. Mimari

### 6.1 Süreçler

```
Electron main  ── pencere, tray, menü, güncelleme; iş mantığı yok
   │ MessagePort
utilityProcess "core"  ── tüm iş mantığı (aşağıda); UI yeniden yüklense de oturumlar yaşar
   │ stdio / JSON-RPC / ACP
claude · codex · agy alt süreçleri  ── Windows Job Object içinde (KILL_ON_JOB_CLOSE)
   ▲
renderer (React)  ── yalnızca arayüz; contextIsolation açık, nodeIntegration kapalı, tipli IPC
```

### 6.2 Paketler (monorepo, mevcut repo içinde)

- `core/` — **Electron'a bağımlı olmayan** headless TS paketi. vitest ile Electron'suz test edilir.
  - `providers/` — `ProviderAdapter` arayüzü + `claude`, `codex`, `agy` adaptörleri.
  - `sessions/` — oturum yöneticisi: başlatma, mesaj, onay kuyruğu, durdurma, devret, alt ajan ağacı.
  - `readers/` — v1 okuyucuları (salt okunur oturumlar, alt ajan transkriptleri, limitler); v1'den taşınır.
  - `mcp/` — uygulamanın MCP sunucusu (`spawn_agent`, `list_roles`, `send_to_agent`, durum sorgusu).
  - `roles/`, `layouts/`, `office/` — kalıcı kayıtlar (SQLite).
  - `process/` — süreç başlatma, Job Object, temiz kapanış.
- `app/` — Electron main + preload.
- `ui/` — React arayüzü (v1 `web/` buradan evrilir): paneller, sohbet, onay kartları, diff, alt ajanlar, limitler, terminal (xterm.js), ofis (canvas) ve ofis düzenleyici.
- `shared/` — tipler ve şemalar (v1'de zaten var).

### 6.3 ProviderAdapter (ortak arayüz)

Komutlar: `startSession(cwd, model, effort, opts)`, `send(text, attachments?)`, `respondApproval(id, allow|deny, scope?)`, `interrupt()`, `setModel()`, `setEffort()`, `close()`.

Olay akışı (tek tip): `message.delta`, `message.done`, `tool.call`, `tool.result`, `approval.request`, `file.diff`, `subagent.spawn/update/end`, `usage`, `status` (running / waiting-approval / idle / error / ended).

Her protokol mesajı sınırda **Zod** ile doğrulanır; tanınmayan alan/mesaj hata değil, uyarı + ham kayıt olur (CLI sürüm farkları uygulamayı düşürmez). Her adaptör için kayıtlı gerçek oturum dökümleriyle (fixture) sözleşme testleri.

- **Claude:** NDJSON stream-json; onaylar `--permission-prompts host` ile uygulamaya gelir.
- **Codex:** `codex app-server` JSON-RPC; tipler `codex app-server generate-ts` ile **kurulu Codex sürümüne sabitlenerek** üretilir ve repoya girer; sürüm değişince yeniden üretilir.
- **agy:** `agy acp` + `@agentclientprotocol/sdk` (istemci rolü); model `--model`, efor `--effort`, mod `--mode`.

### 6.4 Salt okunur oturumlar ve alt ajanlar

v1 okuyucuları aynen kullanılır (Claude `~/.claude/projects` + `subagents/`, Codex `~/.codex/sessions`, agy `~/.gemini/antigravity-cli/brain` + `conversation_summaries.db` `parent_conversation_id`). Uygulamanın açtığı alt ajanların ağacı zaten bilinir (MCP üzerinden açıldıkları için); CLI'ın kendi içinde açtığı alt ajanlar (ör. Claude Task) transkriptten okunur.

### 6.5 MCP sunucusu ve roller

- Uygulama başlattığı her ana oturuma kendi MCP sunucusunu oturum başına verir (Claude `--mcp-config`, Codex `-c` config geçersiz kılma, agy için uygun bayrak — doğrulanacak). Global config dosyalarına yazılmaz.
- Taşıma: `127.0.0.1` üzerinde Streamable HTTP + çalıştırma başına rastgele bearer token (yerel başka süreçlerin erişimini engellemek için).
- `spawn_agent(role, task)` → rol kaydındaki sağlayıcı/model/efor/talimatlarla uygulamanın kontrollü yeni oturumu; ebeveyn oturuma bağlanır; ofiste rolün masasında karakter belirir.
- Alt ajan açma onayı modu (onaysız / onaylı / eşikli) burada uygulanır; onaylı modda sohbette "Coder'ı Codex Sol high ile açayım mı?" kartı.
- **Başlangıç rolleri** (az sayıda; rol sayısı arttıkça ana ajanın seçimi kötüleşir): scout, researcher, coder, coder-critical, reviewer, reviewer-critical — `~/.claude/agents` karşılıklarının sağlayıcıdan bağımsız hali. Kullanıcı ekler/düzenler.
- Rol listesi tek doğruluk kaynağıdır; uygulama için ince bir orkestrasyon skill'i (hangi işte hangi rol) yazılır ve rol listesini uygulamadan (`list_roles`) okur, tabloyu kopyalamaz.

### 6.6 Devret

"X'e devret": (1) mevcut oturumdan sabit bir devir istemiyle özet istenir (amaç, kararlar, yapılanlar, açık işler, değişen dosyalar); (2) özet alınamazsa uygulama transkriptten özet çıkarır (son N mesaj + değişen dosya listesi + diff özeti); (3) hedef sağlayıcıda aynı çalışma alanında yeni oturum açılır, özet ilk mesaj olur; (4) iki sekme de kalır, eski oturum kapanmaz.

### 6.7 Limitler

v1 kaynakları: Claude statusline köprüsü (v1 kuralları aynen), Codex rate limit verisi, agy `/usage` (PowerShell/execFile ile, Git Bash değil). Kontrollü oturumların akışında gelen kullanım verisi varsa ek kaynak olarak kullanılır.

### 6.8 Ofis

- **Tarz (Samet):** üstten (hafif önden) bakış, sıcak piksel; ahşap zemin, halı, bitki, pencere — rahat, "cozy" bir oda (görsel örnek A). İzometrik, neon/sade ve yandan kesit tarzları reddedildi.
- **Bina ve katlar (Samet, kesit fikrinden):** ofis bir binadır; **her çalışma alanı bir kat**. Yeni çalışma alanı eklemek yeni kat açar (varsayılan kat şablonundan kopyalanır); çalışma alanı kaldırılınca katı arşivlenir. Ekranda her zaman tek bir kat üstten görünür. Kenarda dikey **kat şeridi** (asansör paneli gibi): her kat adı, çalışan ajan sayısı ve bekleyen onay rozeti; tıklayınca kata geçilir. Aktif çalışma alanı sekmesi değişince ofis de o kata geçer (ve tersi). Başka kattaki bir onay rozetle ve bildirimle görünür; ofis kendiliğinden kat değiştirmez. Her katın kendi düzeni vardır, ayrı düzenlenir. Kat geçişinde kısa asansör animasyonu (kapatılabilir).
- **Kapsam (Samet, Claude önerisiyle):** bu sürümde ofis yalnızca canlı sahne + düzenleyici. Puan kazanma, mobilya kilidi açma gibi oyunlaştırma **yok**; ofis çalıştıktan sonra ayrı bir aşama olarak değerlendirilir. Tüm mobilyalar baştan açıktır.
- Canvas 2D, 16 px karo ızgarası, BFS yol bulma, 16×32 karakter spriteları (pixel-agents mimarisinden fikir; kod MIT, çizimler kullanılmaz).
- Durum eşlemesi: çalışıyor → masada yazma/okuma animasyonu; onay bekliyor → konuşma balonu (tıklanınca onay kartı); boşta → dolaşma; hata → kırmızı işaret; bitti → masadan kalkma.
- Rol karakterleri kendi masalarında; isimsiz/geçici alt ajanlar ebeveynin masası yanında.
- Masaya/karaktere tıklayınca çekmece: Sohbet | Terminal | Diff.
- **Düzenleyici:** mobilya yerleştir/taşı/döndür/sil, zemin ve duvar boyama, masa ↔ rol eşleme, karakter görünümü seçimi; ofis düzeni kaydedilir. Geri al/yinele.
- **Varlıklar:** önce Samet telifsiz paketlere bakacak; lisans **değiştirme ve dağıtım** izni vermeli (ör. CC0). Bulunamayan kısımlar kendimiz üretilir. Varlıklar tek bir sprite atlası + JSON tanım biçiminde yüklenir, böylece paket değiştirmek kod değiştirmez.
- Pencere gizli/simge durumunda veya Ofis paneli kapalıyken çizim döngüsü durur.
- **Faz 7 notu:** katlar şablondan türetilir (`floorTemplate`); her katın kendi kayıtlı düzeni ve düzenleyici faz 8'de gelir.
- **Faz 8 notu:** her katın düzeni `office_layouts` tablosunda çalışma alanı başına bir satırdır; satır yoksa kat şablondan gelir (şablona eşit kaydetmek satırı siler, kat yeni rolleri izlemeye devam eder). Varlık paketi biçimi v2: mobilya, boya ve oturma kareleri atlas JSON'unda veri olarak tanımlıdır. Varsayılan şablon henüz kullanıcı tarafından düzenlenemez.

### 6.9 Layout system

Use an MIT-compatible docking library. Templates live in code and user layouts in SQLite. The fixed top bar holds workspace and session tabs, New session, and the layout menu. Compact limits stay visible in the sidebar outside the scrolling session list. The dockable Limits panel holds the detail cards. The composer holds model and effort selection and hand-off. Pending approvals and subagent status remain visible when panels close.

Design phase note (2026-12-05): design tokens (color, type, spacing, radius, elevation, motion) live only in `ui/src/theme/tokens.ts`; `tokens.css` is generated from it. Themes are System / Dark / Light (`ServerSettings.theme`, default System, which follows the OS through `nativeTheme`). Only system fonts are used (Segoe UI Variable / Cascadia Mono stacks, no remote fonts); mono is limited to code, paths, ids and numbers. A unit test checks that every text/background token pair meets WCAG AA in both themes. At widths of 900 px or less the sidebar becomes a rail with a Sessions overlay. Recent folders, History, Rename and Archive sit in the top bar's Workspace menu.

Phase 9 note (2026-12-05, §2.13 / §6.8): terminals are real PTYs in the core process (`node-pty` 1.1.0, ConPTY), opened only from a `workspaceId` or the frozen `CLI_SETUP` table, never from a renderer command string. The dock Terminal panel and the office drawer attach to the same core terminals; output is replayed after a renderer reload. Closing a terminal kills its process tree, and quitting the app ends every terminal (`closeAll` in `CoreHub.stop()`, the Job Object as backstop).

### 6.10 Kalıcılık

SQLite (`core` içinde): roller, kullanıcı düzenleri, ofis düzeni, uygulamanın başlattığı oturumların kaydı (sağlayıcı, yerel oturum id, çalışma alanı, ebeveyn), ayarlar. v1'deki `node:sqlite` kuralı (`util/sqlite.ts` üzerinden) geçerli; Electron'un gömülü Node sürümü `node:sqlite` desteklemiyorsa builder alternatifi seçer.

### 6.11 v1'in durumu

v1 aynı repoda evrilir ve çalışır tutulmaz (Samet v1'i kullanmıyor); `server/src` okuyucuları `core/readers`'a, `web/` → `ui/`'ye taşınır. Ayrı bir web sürümü bakımı yapılmaz. `core` içindeki HTTP/WS sunucusu korunursa tarayıcıdan **yalnızca salt okunur** görünüm açılabilir (kontrol komutları tarayıcıya açılmaz).

### 6.12 Dağıtım ve açık kaynak

Samet uygulamayı **açık kaynak (MIT)** yayınlayacak. İsteyen kurulum dosyasıyla tek tıkla kurup çalıştırır (zorunlu), isteyen kaynaktan derler. Bu yüzden uygulama baştan **başkalarının makinesinde çalışacak** şekilde yazılır:

- **Kişisel varsayım yok:** Samet'e özgü yollar ve araçlar (Beyin, `~/Desktop/projects` filtresi, kişisel skill/agent dosyaları, `agy-quota.ps1` gibi betikler) koda gömülmez. Hepsi ayar, otomatik algılama ya da isteğe bağlı eklenti olur.
- **İlk açılış sihirbazı:** kurulu CLI'ları ve sürümlerini algılar (`claude`, `codex`, `agy`), giriş yapılıp yapılmadığını gösterir. Eksik CLI için "Kur" butonu: sağlayıcının **resmi** kurulum komutunu kullanıcıya gösterir ve onayıyla çalıştırır (komutlar aşama 9'da doğrulanır); giriş için CLI'ın kendi giriş akışını gömülü terminalde açar. CLI'lar uygulamayla paketlenmez; kullanıcı kendi hesabıyla giriş yapar. **Sağlayıcılar isteğe bağlıdır (Samet):** kullanıcı sihirbazda hangilerini kullanacağını seçer — 1, 2 ya da 3; hiçbiri zorunlu değildir, sonradan Ayarlar'dan eklenip çıkarılır. Kapalı sağlayıcı arayüzde hiç görünmez (sekme, limit çubuğu, model listesi, devret hedefi, rol seçenekleri). Kapalı sağlayıcıya bağlı bir rol "sağlayıcı kapalı" uyarısıyla pasifleşir; `list_roles` onu ana ajana göstermez. Tek sağlayıcıyla da tüm özellikler (alt ajanlar, roller, ofis, diff) çalışır; yalnızca sağlayıcılar arası devret gizlenir.
- **CLI sürüm uyumu:** desteklenen en düşük sürümler belgelenir; bilinmeyen sürümde uygulama çalışmaya devam eder, tanınmayan protokol mesajları uyarı olur (bkz. §6.3 Zod). Codex tipleri sabitlenmiş sürümden üretilir, farklı sürümler çalışma anı doğrulamasıyla karşılanır.
- **Kullanıcı dosyasına dokunan özellikler isteğe bağlı:** statusline köprüsü (Claude limitleri) varsayılan kapalı; açılırken ne değiştireceğini söyleyen onay ekranı, kapanışta bayt-özdeş geri yükleme.
- **Telemetri yok;** uygulama hiçbir yere veri göndermez.
- **Kurulum dosyası:** Windows için tek tıkla NSIS installer (electron-builder; yönetici izni gerektirmeyen kullanıcı başına kurulum, kurulum sonunda uygulamayı başlatır) + GitHub Releases üzerinden otomatik güncelleme (electron-updater). **Kod imzalama yok** (Samet: bütçe yok). Sonuç: SmartScreen "bilinmeyen yayıncı" uyarısı çıkar; README'de "Ek bilgi → Yine de çalıştır" adımı ekran görüntüsüyle anlatılır ve Release'lerde SHA-256 sağlama toplamları yayınlanır. İmzasız kurulumda otomatik güncellemenin çalıştığı aşama 10'da doğrulanır.
- **CI:** GitHub Actions — her PR'da test + typecheck; etiketlenen sürümde installer derlenip Release'e yüklenir.
- **Platform:** ilk sürüm Windows. Kod macOS/Linux'a kapı kapatmaz: süreç yönetimi soyutlanır (Windows'ta Job Object, POSIX'te süreç grubu), yollar platformdan bağımsız çözülür.
- **Lisanslar:** uygulama lisansı izin verici bir lisans (bkz. §9a.8). Bağımlılıklar bununla uyumlu olmalı (paketlenen kodda GPL yok); CI'da lisans denetimi. Ofis varlıkları yalnızca dağıtıma izin veren lisanslarla (ör. CC0), `CREDITS` dosyasıyla. Sağlayıcıların resmi logoları kullanılmaz (marka hakkı); sağlayıcılar renk ve isimle ayırt edilir.
- **Yayından önce:** git geçmişi kişisel veri/sır taraması (kullanıcı adı içeren yollar, `HANDOFF` notları, test fixture'larındaki transkript parçaları). Fixture'lar anonimleştirilmiş/sentetik olmalı.
- **Sağlayıcı kullanım koşulları:** Samet, benzer çok sayıda açık kaynak proje olduğu için sorun görmüyor; ayrı bir kontrol aşaması yok. Uygulama yalnızca kullanıcının kendi kurduğu CLI'ları kendi girişiyle çalıştırır; kimlik bilgisi okumaz, saklamaz, taşımaz.
- **Belgeler:** README, katkı rehberi ve kod yorumları İngilizce. Tasarım/plan belgeleri (`docs/superpowers`) Türkçe kalabilir.


Phase 9 note (2026-12-05): install and sign-in commands come from the providers' official docs and are recorded with sources in `docs/superpowers/research/2026-12-05-cli-setup-probe.md` (frozen in `core/src/onboarding/cliSetup.ts`). Vendors document no minimum versions, so the app minimums are the probed versions (Claude 2.1.332, Codex 0.172.0, agy 1.5.20); an older CLI shows a warning but stays usable. Sign-in state is read only from documented status commands (`claude auth status`, `codex login status`); agy has none and shows "unknown". Install runs only after a confirmation, in a visible terminal.

## 7. Kısıtlar

- Windows 11 öncelikli. Tüm yerel sunucular yalnızca `127.0.0.1`.
- Uygulama sağlayıcılara kendisi ağ isteği atmaz; her şey CLI'lar üzerinden (v1 kuralı, agy `/usage` dahil).
- CLI global config dosyalarına yazılmaz; oturum başına bayrak/ortam kullanılır. Statusline köprüsü v1 sözleşmesiyle (yalnızca başarılı port bind sonrası kur, kapanışta bayt-özdeş geri yükle).
- Electron güvenliği: contextIsolation, nodeIntegration kapalı, sandbox'lı renderer, tipli IPC, uzak içerik yüklenmez.
- Kişisel veri, token, `.env` içeriği hiçbir dış servise gönderilmez.
- Commit mesajlarında AI attribution yok.
- Testler: `core` Electron'suz vitest; adaptörler için fixture tabanlı sözleşme testleri.

## 8. Aşamalar (öneri sırası)

1. **İskelet:** monorepo yapısı, Electron + utilityProcess + renderer, v1 okuyucularının ve arayüzünün taşınması (salt okunur özellik eşitliği, testler yeşil), Job Object.
2. **Claude kontrolü:** sohbet, akış, onay kartları, durdurma, model/efor.
3. **Codex ve agy kontrolü:** aynı arayüzle.
4. **Çalışma alanı + sağlayıcı sekmeleri + devret.**
5. **MCP sunucusu + roller + alt ajan açma onay modları.**
6. **Düzen sistemi:** docking, üç şablon, kayıtlı düzenler.
7. **Ofis sahnesi** (canlı durum).
8. **Ofis düzenleyici + varlıklar.**
9. **Terminal paneli, ilk açılış sihirbazı, cilalama.**
10. **Dağıtım:** installer, otomatik güncelleme, CI, lisans denetimi, yayın öncesi geçmiş taraması (§6.12).

## 9. Builder'a bırakılanlar

- Docking kütüphanesi, durum yönetimi, IPC şema araçları.
- Job Object uygulama biçimi (`koffi` ile kernel32 veya küçük yardımcı exe).
- Electron paketleme aracı ve `node-pty` derleme hattı.
- Ofis karo/sprite boyutlarında ince ayar, animasyon kare sayıları.
- Devret özet isteminin metni.
- "Eşikli" onay modunun varsayılan eşiği (ör. Opus, xhigh/max efor, Neon).

## 9a. Netleştirilenler (builder check sonrası, Claude'un kararları — Samet kontrol edecek)

1. **`spawn_agent` sözleşmesi:** hemen alt ajan id'si döner (uzun süren MCP çağrısı yok). Sonuç için `wait_agent(id, timeout)` ve `get_agent_status(id)` araçları. **Derinlik 1:** uygulamanın açtığı alt ajanlara MCP sunucusu verilmez, alt ajan alt ajan açamaz (Samet'in mevcut orkestrasyon kuralıyla aynı: "subagents never spawn subagents"). Ek güvenlik: aynı anda çalışan alt ajan sayısı için ayarlanabilir üst sınır (varsayılan 5); sınır aşılırsa onay modundan bağımsız onay istenir.
2. **Varsayılan izin seviyesi:** uygulamanın başlattığı oturumlar her CLI'ın standart "soran" modunda açılır (Claude varsayılan izin modu, Codex workspace-write sandbox + istek üzerine onay, agy varsayılan mod). Rol kaydı bunu geçersiz kılabilir (ör. reviewer salt okunur / plan modu). "Her zaman izin ver" yalnızca o oturum için geçerlidir; kalıcı izinler rol ayarlarından düzenlenir. Rolün "izinli araçlar" alanı her CLI'ın kendi mekanizmasına eşlenir (Claude `--allowedTools/--disallowedTools`, Codex sandbox/approval politikası, agy `--mode`); bir CLI'da birebir karşılığı olmayan kısıt arayüzde "bu sağlayıcıda uygulanamıyor" diye gösterilir, sessizce yok sayılmaz.
3. **Uygulama yeniden başlayınca kaldığı yerden devam (Samet: zorunlu hedef):** kapanışta tüm alt süreçler sonlandırılır; açılışta kayıtlı kontrollü oturumlar (ana oturumlar ve alt ajanlar, sekmeleri ve düzeniyle) **kontrollü olarak** sürdürülür. Salt okunura düşmek kabul edilmez. Her adaptörde `resume` metodu; sıra:
   1. Yerel sürdürme: Claude `claude -p --resume <session-id>` (stream-json ile), Codex app-server `thread/resume` (şemada var, doğrulandı), agy ACP `session/load` (agy'nin `initialize`'da `loadSession` yeteneği bildirip bildirmediği aşama 1'de doğrulanacak).
   2. agy ACP'de `session/load` yoksa: aynı oturumu agy'nin `--conversation <id>` bayrağı + `--input-format/--output-format stream-json` kanalıyla sürdür (bayrak `agy --help`'te var; stream-json ile birlikte çalıştığı doğrulanacak).
   3. İkisi de olmazsa: aynı sağlayıcıda yeni kontrollü oturum + devret özeti (otomatik "kendine devret"), kullanıcıya bir satırla bildirilir.
   Başka yerde açılmış dış oturumlar salt okunur kalır; ancak artık başka yerde canlı değilse (kilit dosyası/süreç yok) "Uygulamada sürdür" ile aynı mekanizmayla kontrollü hale getirilebilir (Claude'un kararı). Devret, salt okunur dış oturumlardan da yapılabilir (özet transkriptten çıkarılır).
4. **Ofis görselleri:** varlık paketi gelene kadar aşama 7–8 basit yer tutucu çizimlerle (aynı sprite atlası + JSON biçiminde) ilerler; paket gelince yalnızca varlık dosyaları değişir. Görsel aşamaları varlıklara bağımlı değildir.
5. **v1 sürekliliği gerekmiyor (Samet):** v1 kullanılmıyor; v2 aynı repoda doğrudan v1'in yerine geçer, v1'i çalışır tutmak için ek iş yapılmaz. GitHub: `SametDrs/agent-dashboard` (private, mevcut).
6. **Paralel alt ajan çalışma klasörü — karma (Samet):** varsayılan olarak tüm alt ajanlar çalışma alanı klasörünü paylaşır. Rol ayarında "ayrı worktree'de çalış" seçeneği (ör. paralel coder'lar); yalnızca git depolarında etkin. Worktree'li alt ajan bitince uygulama değişiklikleri birleştirme adımı sunar (diff önizleme → birleştir / at; çakışmada çakışan dosyalar gösterilir, otomatik çözüm yok). Diff kaynakları: oturum başına ajanın düzenleme olayları (`file.diff`) + çalışma alanı genelinde git diff (git deposuysa); Bash ile yapılan değişiklikler oturum diff'inde değil, çalışma alanı diff'inde "atanmamış" olarak görünür.
7. **CLI'ların yerel alt ajanları açık (Samet):** Claude'un Task/Explore gibi yerel alt ajanları kontrollü oturumlarda açık kalır; transkriptten okunur, ofiste ebeveyn masasının yanında görünür, salt okunurdur. Başka sağlayıcıya iş vermek yalnızca `spawn_agent` ile (orkestrasyon skill'i bunu söyler; `codex exec`/`agy -p` gibi Bash ile alt ajan açmak önerilmez). Ayarlarda "yerel alt ajanları kapat" seçeneği (Claude için `--disallowedTools` ile).
8. **Lisans (Samet):** MIT.
9. **Arayüz dili (Samet):** İngilizce (varsayılan) ve Türkçe; Ayarlar'dan değiştirilir. i18n altyapısı baştan kurulur, arayüz metinleri koda gömülmez; yeni dil eklemek yalnızca çeviri dosyası eklemektir.

Son gözden geçirmede eklenenler (konuşulmamıştı; Claude'un kararları — Samet kontrol edecek):

10. **Bildirimler:** pencere arka planda/simge durumundayken onay isteği, alt ajan bitişi/hatası ve "takıldı?" durumu için Windows bildirimi + tray simgesinde bekleyen onay rozeti; türleri Ayarlar'dan açılıp kapanır. v1 sesleri korunur. (v1'de bildirim hedef dışıydı; kontrol uygulamasında bekleyen onayı kaçırmamak için gerekli — bkz. anti-hedef "kaybolan onay".)
11. **İzin modu seçici:** mesaj kutusunda model/eforun yanında oturum başına izin modu (sor / düzenlemeleri kabul et / plan / tam otomatik). "Tam otomatik" (CLI'ların `--dangerously-skip-permissions` karşılığı) kırmızı uyarı ve onayla açılır, varsayılan asla değildir.
12. **Ofis ve çalışma alanları (Samet: her çalışma alanı bir kat, bkz. §6.8):** roller global, masalar kat başına. Yeni kat şablondan gelir: her rol için bir masa, ana ajan masaları (sağlayıcı başına bir), birkaç yedek masa ve bir dinlenme köşesi. Kullanıcı bir rolü bir katta masasız bırakabilir. Bir alt ajan, ebeveyninin çalışma alanının katında görünür. Aynı rolden aynı katta birden fazla alt ajan varsa ilki rolün masasına, diğerleri yedek masalara oturur; yedek yoksa ayakta bekler. Masası olmayan rolün ajanı yedek masaya oturur. Boştaki karakterler o katın dinlenme köşesinde vakit geçirir.
13. **Sohbet özellikleri:** ekran görüntüsü/görsel yapıştırma (sağlayıcı destekliyorsa; desteklemiyorsa buton pasif ve nedeni yazılı); dosya/klasör sürükle-bırak ile yol ekleme; sağlayıcıya özgü komutlar (ör. `/compact`) protokol destekliyorsa iletilir; uygulama komutları `/new`, `/handoff`, `/role`.
14. **Çalışma alanları ve geçmiş:** çalışma alanı klasör seçiciyle eklenir, son kullanılanlar listelenir. Her çalışma alanında geçmiş oturumlar listesi (arama ile); geçmişten bir oturum "Uygulamada sürdür" ile açılabilir (§9a.3).
15. **Veri yeri:** uygulama verisi `%APPDATA%/<uygulama-adı>` altında; kaldırmada kullanıcıya "verileri de sil" seçeneği; statusline köprüsü kuruluysa kaldırmadan önce geri yüklenir.
16. **v1'den taşınanlar:** token kullanım grafiği, takılma tespiti, temalar ve sesler korunur. v1 mini mod (açık `documentPictureInPicture` hatası) taşınmaz; yerine ileride ayrı küçük Electron penceresi düşünülebilir (bu sürümde yok).
17. **Uygulama adı:** açık kaynak yayından önce kesinleşir; kod ve veri yolları adı tek bir sabitten okur, böylece sonradan değiştirmek ucuzdur.
## 10. Açık riskler ve doğrulanacaklar

- `--permission-prompts host` akışının tam biçimi (Claude) — ilk aşamada gerçek oturumla doğrulanacak.
- `codex app-server` onay ve durdurma mesajları; Codex'in alt ajanları ayrı rollout dosyası olarak yazıp yazmadığı (bilinmiyor).
- `agy acp`'nin araç onayı, durdurma, model/efor değiştirme desteği; agy CLI (`~/.gemini/antigravity-cli`) ile IDE (`~/.gemini/antigravity`) yollarının ikisinin de gerekip gerekmediği.
- Oturum başına MCP verme yolunun üç CLI'da da çalıştığı (özellikle agy).
- ACP Rust/TS paketlerindeki sık büyük sürüm atlamaları — sürümler sabitlenir.
- Electron boşta RAM'i; gün boyu açık kalmada bellek sızıntısı (ofis canvas, xterm geri kaydırma sınırı, transkript tamponları).
- Ofis varlıklarının lisansı.
