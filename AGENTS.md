
# Orkestrasyon politikasi (bir ust dizin)

Bu proje `C:\Users\canyi\Desktop\opencode projeler` altinda yer aliyor. Ortak
orkestrasyon politikasi bir ust dizindeki `AGENTS.md` dosyasinda. Bu klasor
kendi basina bir git deposu oldugu icin o dosya otomatik bulunmayabilir:
herhangi bir delegasyon yapmadan once onu oku.

## Muse Spark bir model secenegi DEGILDIR

Model listende "Muse" ya da "Spark" arama - orada yok. Muse Spark'a yalnizca
yerel OpenCode CLI uzerinden, su script'lerle ulasilir:

    orchestration\Dispatch-Muse.ps1     tek gorev
    orchestration\Dispatch-Plan.ps1     cok adimli plan

Erisilebilir mi diye bakmak icin:

    & 'C:\Users\canyi\Desktop\opencode projeler\orchestration\Serve-Muse.ps1' -Status

Kullanici "muse spark subagentlariyla yap" dediginde kastettigi budur:
`hl-explorer`, `hl-reviewer`, `hl-implementer`, `hl-tester` worker'lari.

Her iki script de varsayilan olarak dry-run'dir; `-Approved` verilmedikce
modele hicbir sey gitmez. Once dry-run ciktisini kullaniciya goster, onay al,
sonra ayni komutu `-Approved` ile calistir.

## Native subagent kullanma

Bu dizin altindaki isler icin kendi native subagent'larini hic kullanma.
Script'ler erisilemez gorundugunde yedek olarak da, "sadece kesif kismi icin"
de, onlarla paralel olarak da kullanma. Burada delegasyon demek OpenCode
worker'lari demek, baska bir sey degil.

Sebebi: bu duzenin butun amaci neyin calistigini dogrulayabilmek - sabit model,
role gore sabit izinler, writer kilidi ve oncesi/sonrasi snapshot iceren run
kaydi. Native subagent'ta bunlarin hicbiri yok, dolayisiyla ciktisi ayni sekilde
dogrulanamaz ve kullanicinin onayladigi seyi sessizce degistirir.

Kendi subagent'larina "Muse" ya da "Spark" adini vermek daha da kotusu: gercekte
hangi modelin calistigini gizler. Bunu asla yapma.

Script'ler gercekten calismiyorsa kullaniciya durumu ve nedenini soyle ve dur.
Isi kendin inline yapman sorun degil, cogu zaman dogru cevap odur. Sessizce
baska bir delegasyon mekanizmasina gecmek sorundur.

## superpowers skill'leri burada gecerli degil

`dispatching-parallel-agents` ve `subagent-driven-development` skill'leri "kendi
subagent'larini paralel dagit" der ve tam da kullanicinin burada kullandigi
ifadelerle tetiklenir. Bu dizin altinda ikisi de gecersizdir: paralel is
OpenCode `hl-*` worker'larina gider.

`subagent-driven-development`'in "gorevler arasinda insana danisma, durmadan
devam et" talimati da burada gecerli degildir. Her dispatch icin kullanicidan
onay alinir; bunu bir skill degil kullanici belirler.

Ayni eklentinin diger skill'leri (systematic-debugging, test-driven-development,
verification-before-completion, writing-plans) etkilenmez.
