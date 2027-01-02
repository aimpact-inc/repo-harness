<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Repo Harness havuç logosu" width="96">

# Repo Harness

### Büyüyen harness

[![Latest release](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#hızlı-başlangıç)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#desteklenen-ajanlar)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[Neden kullandıkça iyileşir](#neden-kullandıkça-iyileşir) · [Hızlı başlangıç](#hızlı-başlangıç) · [Uygulamada nerede bulunur](#uygulamada-nerede-bulunur) · [Bir değişiklik nasıl tamamlanır](#bir-değişiklik-nasıl-tamamlanır) · [Desteklenen ajanlar](#desteklenen-ajanlar)

</div>

---

<a href="https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.en.mp4"><img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/0-intro.en.webp" alt="46 saniyelik İngilizce tanıtım filmi: ham bir fikir ekilir, kullanıcılar neyin doğru olduğunu söyler, agent’lar çıkmaz kökleri keser ve havuç her turda büyür" width="100%"></a>

<div align="center">

[Sesli izleyin (İngilizce, 46 saniye)](https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.en.mp4)

</div>

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/1-cover.tr.svg" alt="Ham bir fikirden insanların gerçekten ihtiyaç duyduğu ürüne: toprağın altındaki karalama önce taslağa, sonra kullanıcıların sevdiği büyük bir havuca dönüşür" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/2-bring-the-idea.tr.svg" alt="Siz yalnızca fikri getirin. Şartname yazmayın, ajanlar ne istediğinizi yine de anlar: bir tohum ekilir, üç ajan da aynı havucu düşünür" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/3-users-show-you.tr.svg" alt="Doğruyu kullanıcılar gösterir. Söylediklerini getirin, ürün o yöne büyüsün: yapraklar güneşte duran kullanıcılara uzanır" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/4-trial-and-error.tr.svg" alt="Deneme yanılma ajanların işi. Siz tek resme bakın, milyon token’ı ajanlar okusun: ajanlar toprağın altında boşa giden kökleri keser" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/5-better-with-use.tr.svg" alt="Kullandıkça daha iyi. Kökü derin olan iyi büyür: her geri bildirimde kök derinleşir, yapraklar gürleşir" width="100%">

## Neden kullandıkça iyileşir

- **Bir kez söylemeniz yeter.** İstediğiniz ve düzelttiğiniz her şey beyaz tahtada kalır. Ajanlar başlamadan önce onu okur.
- **Aynı çıkmaz için iki kez ödemeyin.** Sağlam fikirler özellik ağacında kalır. Bırakılanların nedeni de yazılı kalır.
- **Kodu okumadan projeyi anlayın.** Mimari haritası kodun şu anki hâlini hem size hem ajanlara gösterir.
- **Ayarlarla uğraşmadan başlayın.** Tek komut uygulamayı kurar ve zaten kullandığınız ajanlara bağlar.
- **Yalnızca önemli olana karar verin.** Yön, merge ve sürüm sizin kararınızdır. Seçenekler ve kanıtlar önceden hazırlanır.
- **Geliştiriliyor: Night Shift.** Siz dinlenirken kararlaştırılan işler ilerler.

## Hızlı başlangıç

### 1. Uygulamayı kurun

Git ile kurulu ve oturumu açık en az bir [desteklenen ajan](#desteklenen-ajanlar) gerekir.

```bash
# macOS ve Linux
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows (PowerShell). Önce Git for Windows kurun.
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

Kurulum betiği indirilen dosyayı doğrular, uygulamayı kurar ve ajanlarınıza bağlar. `rh` komutunu da ekler. Ajanların çalıştığı [Herdr](https://herdr.dev/) terminal hizmeti yoksa onu da kurar. `PATH` için bir yönerge gösterirse uygulayın. Codex yeni hook’ları ancak siz `/hooks` ile onayladıktan sonra çalıştırır.

> macOS’ta tarayıcıdan indirmek yerine bu komutu kullanın. Uygulama henüz Apple’ın doğrulama (notarization) sürecinden geçmedi, bu yüzden macOS tarayıcıdan indirilen sürümü engeller.

### 2. İlk projenizi açın

Uygulama İngilizce ve Çincedir. Aşağıdaki düğmeler İngilizce adlarıyla yazılmıştır.

1. **Repo Harness** uygulamasını açın. Elinizdeki proje için **Open repository**, sıfırdan başlamak için **New project** seçin.
2. Klasör Repo Harness için yeniyse **Set up and open** düğmesine basın. Yalnızca bir `.ai` klasörü ve birkaç `.gitignore` satırı eklenir. Kodunuz değişmez.
3. PM için ajanı ve modeli seçin. Uygulama bilgisayarınızda bulduklarını listeler.
4. Kodu kimin yazıp kimin inceleyeceğini seçin ya da **Keep current preferences** düğmesine basın.
5. **Start project introduction** düğmesine basın. Hazırlanan mesajı okuyun, isterseniz değiştirin ve gönderin.

PM projeyi okur, neyin hazır olduğunu anlatır ve yalnızca sizin vermeniz gereken kararları sorar.

Yalnızca kendi bilgisayarınızla başlayabilirsiniz. Beyaz tahta, issue ve pull request için bir GitHub deposu gerekir. İhtiyaç duyduğunuzda **Tools** bölümünden GitHub’da oturum açın.

### Güncelleme ve kaldırma

Güncellemek için kurulum betiğini yeniden çalıştırın. Uygulama kendiliğinden güncellenmez. Repo Harness’in ajanlarınıza eklediklerini kaldırmak için önce `rh uninstall --dry-run` ile bakın, sonra `rh uninstall` çalıştırın. 0.46.0 öncesi kurulumlar yükseltilmez, yeniden kurulur. Proje dosyalarınız kalır. Ayrıntılar [kullanım kılavuzunda](docs/usage.md#update-and-remove) (İngilizce).

## Uygulamada nerede bulunur

| İstediğiniz | Açın |
| --- | --- |
| Hedefi ve kararları görmek, tek cümleyle düzeltmek | **Whiteboard** |
| Ürünün kullanıcılara ne sağladığını ve her özelliğin durumunu görmek | **Whiteboard**, ardından **feature tree** |
| Tüm projelerde sizi bekleyenleri görmek | **Home** |
| Bir projenin PM’iyle konuşmak ve ajanlarını izlemek | Kenar çubuğundaki proje |
| İşin nereye geldiğini görmek | **Progress** |
| Kodun yapısını ve bir değişikliğin nereye dokunduğunu görmek | **Architecture** |
| Ajanların ne yaptığını ve neye karar verildiğini okumak | **Conversation** ve **Docs** |
| Ajan ve model seçmek, kalan kotayı görmek, kurulumu onarmak | **Environment** ve **Tools** |

Ajanlarınızın terminallerinde çalışmak için **Bot** görünümünden **Code** görünümüne geçin. Uygulama okuyamadığı şeyi bilinmiyor olarak gösterir, sıfır ya da bitti saymaz.

## Bir değişiklik nasıl tamamlanır

1. PM hedefi, sınırları ve işin ne zaman bitmiş sayılacağını içeren bir GitHub issue’su yazar.
2. Bir ajan işi alır. Kendi dalında ve deponun kendi kopyasında çalışır, böylece birkaç ajan aynı anda ilerler. Bitince pull request açar.
3. Risk gerektirdiğinde başka bir ajan inceler. Kodu yazan ajan kendi kodunu incelemez.
4. PM ne yapılmasını önerdiğini söyler, siz merge eder ya da geri gönderirsiniz.

Sürümler, canlı ortama dağıtımlar, parolalar ve anahtarlar sizde kalır. Ajanlar bilgisayarınızda, zaten sahip olduğunuz aboneliklerle çalışır. Repo Harness’in kendi barındırılan hizmeti yoktur.

## Desteklenen ajanlar

| Ajan | Kod yazar | İnceler | Bağlantı |
| --- | --- | --- | --- |
| **Claude Code** | Evet | Evet | Kullanıcı düzeyinde hook ve skill’ler |
| **Codex** | Evet | Evet | Kullanıcı düzeyinde hook ve skill’ler. Hook’ları `/hooks` ile onaylayın |
| **Antigravity** | Evet | Yedek olarak | `rh install --target antigravity` sonrasında kullanıcı düzeyinde hook ve skill’ler |
| **Pi** | Evet | Evet | Pi için Repo Harness paketi |

Uygulama, bulduğu ve PM olabilecek ajan ve modelleri gösterir. Her ajan kendi izinlerini ve oturumunu korur. Repo Harness bunları değiştirmez.

Masaüstü uygulaması macOS (Apple silicon ve Intel), Windows (x64) ve Linux (x64) üzerinde çalışır. Linux arm64 için [yalnızca komut satırı](docs/usage.md#install-in-depth) vardır.

## Daha fazlası

Bu sayfalar İngilizcedir.

- Komut satırı, hook’lar ve bulut oturumları: [README.md](README.md#under-the-app)
- Ayrıntılı kurulum ve komutlar: [kullanım kılavuzu](docs/usage.md)
- Katkıda bulunma: [Contributing](README.md#contributing)
- Sürüm geçmişi: [`docs/CHANGELOG.md`](docs/CHANGELOG.md)

## Lisans

MIT. Bkz. [`LICENSE`](LICENSE).
