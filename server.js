const express = require('express');
const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

// ── Certificado A1 no formato antigo ─────────────────────────────────────────
// 24/12/2026. O Playwright carrega o .pfx pelo Node, e o Node 18+ traz
// OpenSSL 3, que se recusa a abrir PKCS#12 selado com RC2/3DES -- que e
// exatamente como as ARs brasileiras ainda emitem o A1. O erro que chega na
// tela do cliente e este:
//     Failed to load client certificate: Unsupported TLS certificate.
//     Most likely, the security algorithm of the given certificate was
//     deprecated by OpenSSL.
// O certificado esta intacto; quem mudou foi o OpenSSL. A saida comum e
// ligar NODE_OPTIONS=--openssl-legacy-provider, mas isso afrouxa a cripto do
// processo inteiro e, se o provider legacy faltar na imagem, o servidor nem
// sobe. Aqui a conversao e cirurgica: o binario openssl do sistema, que tem
// o provider legacy, reempacota SO ESTE arquivo em AES-256, e o Node recebe
// um .pfx que ele aceita. A senha nao vai na linha de comando (ficaria
// visivel em `ps`): vai por variavel de ambiente do processo filho.
// Se qualquer passo falhar, segue com o arquivo original -- um certificado
// que ja era moderno nao precisava disso.
function modernizarPfx(pfxPath, senha) {
  const pem = pfxPath + '.pem';
  const novo = pfxPath + '.novo.pfx';
  const env = { ...process.env, PFXPW: senha };
  try {
    // -legacy so existe no OpenSSL 3. Num 1.x a flag nao e reconhecida, mas
    // ali o RC2 e lido sem pedir licenca -- entao vale tentar de novo sem ela.
    try {
      execFileSync('openssl', ['pkcs12', '-legacy', '-in', pfxPath, '-passin', 'env:PFXPW',
                               '-nodes', '-out', pem], { env, stdio: 'pipe' });
    } catch (semLegacy) {
      execFileSync('openssl', ['pkcs12', '-in', pfxPath, '-passin', 'env:PFXPW',
                               '-nodes', '-out', pem], { env, stdio: 'pipe' });
    }
    execFileSync('openssl', ['pkcs12', '-export', '-in', pem, '-passout', 'env:PFXPW',
                             '-out', novo], { env, stdio: 'pipe' });
    try { fs.unlinkSync(pem); } catch {}
    console.log('[cert] reempacotado em AES-256');
    return novo;
  } catch (e) {
    try { fs.unlinkSync(pem); } catch {}
    try { fs.unlinkSync(novo); } catch {}
    console.warn('[cert] nao deu pra reempacotar, segue o original:', String(e.message).slice(0, 120));
    return pfxPath;
  }
}

chromium.use(StealthPlugin());

const app = express();
app.use(express.json({ limit: '50mb' }));
const API_KEY = process.env.API_KEY;

app.get('/health', (req, res) => {
  res.json({ status: 'ok', versao: '7.8.0', timestamp: new Date().toISOString() });
});

function autenticar(req, res, next) {
  if (API_KEY && req.headers['x-api-key'] !== API_KEY) return res.status(401).json({ erro: 'Chave inválida' });
  next();
}

// ── NF-e: Distribuição DFe (NF-e recebidas via SEFAZ) ────────────────────────
app.post('/nfe/distribuicao-dfe', autenticar, async (req, res) => {
  const { pfxBase64, pfxSenha, cnpj, ultimoNsu, ambiente } = req.body;
  if (!pfxBase64 || !pfxSenha || !cnpj) {
    return res.status(400).json({ ok: false, erro: 'pfxBase64, pfxSenha e cnpj obrigatórios' });
  }

  const tpAmb   = ambiente === 'producao' ? '1' : '2';
  const cUF     = '33'; // RJ
  const ultNsu  = String(ultimoNsu || 0).padStart(15, '0');
  const pfxBuf  = Buffer.from(pfxBase64, 'base64');
  const cnpjLimpo = String(cnpj).replace(/\D/g, '');

  const soapXml = `<?xml version="1.0" encoding="utf-8"?><soap12:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap12="http://www.w3.org/2003/05/soap-envelope"><soap12:Body><nfeDistDFeInteresse xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/NFeDistribuicaoDFe"><nfeDadosMsg><distDFeInt xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.01"><tpAmb>${tpAmb}</tpAmb><cUFAutor>${cUF}</cUFAutor><CNPJ>${cnpjLimpo}</CNPJ><distNSU><ultNSU>${ultNsu}</ultNSU></distNSU></distDFeInt></nfeDadosMsg></nfeDistDFeInteresse></soap12:Body></soap12:Envelope>`;

  const host = tpAmb === '1'
    ? 'www1.nfe.fazenda.gov.br'
    : 'hom1.nfe.fazenda.gov.br';
  const path = '/NFeDistribuicaoDFe/NFeDistribuicaoDFe.asmx';

  console.log(`[nfe-dfe] ${cnpjLimpo} | NSU=${ultimoNsu} | host=${host}`);

  try {
    const xmlResp = await new Promise((resolve, reject) => {
      const bodyBuf = Buffer.from(soapXml, 'utf-8');
      const req2 = https.request({
        host, path, method: 'POST', port: 443,
        pfx: pfxBuf, passphrase: pfxSenha,
        headers: {
          'Content-Type': 'application/soap+xml; charset=utf-8',
          'Content-Length': bodyBuf.length,
        },
        rejectUnauthorized: false,
      }, (resp) => {
        const chunks = [];
        resp.on('data', c => chunks.push(c));
        resp.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
      });
      req2.on('error', reject);
      req2.write(bodyBuf);
      req2.end();
    });

    console.log(`[nfe-dfe] resposta ${xmlResp.length} bytes | preview: ${xmlResp.slice(0, 200)}`);
    return res.json({ ok: true, xmlResposta: xmlResp });

  } catch (e) {
    console.error('[nfe-dfe] erro:', e.message);
    return res.status(500).json({ ok: false, erro: e.message });
  }
});

// ── e-CAC ────────────────────────────────────────────────────────────────────
// A CONSULTA NAO CABE NUMA RESPOSTA HTTP, E ISSO AGORA ESTA MEDIDO. Quem
// chama este scraper e uma edge function do Supabase que morre em 150 s
// exatos -- HTTP 546, WORKER_RESOURCE_LIMIT, cronometrado em 25/12/2026 --
// e a consulta do e-CAC passa disso sozinha: so chegar ao fim do login no
// gov.br leva perto de um minuto e meio, e se ele der certo ainda vem
// quatro paginas do e-CAC pra ler. Cortar timeout nao resolve, adia: ja
// cortei de 90 s pra 15 s e o teto continuou sendo atingido.
//
// Entao o trabalho sai de dentro da resposta. Com 'assincrono: true' a
// chamada volta em segundos com um protocolo, a consulta segue rodando
// aqui, e quem pediu volta buscar em /ecac/tarefa/<protocolo>. Nenhum dos
// dois lados fica esperando o relogio do outro.
const tarefas = new Map();

function limparTarefasVelhas() {
  const limite = Date.now() - 30 * 60 * 1000;
  for (const [id, t] of tarefas) if (t.inicio < limite) tarefas.delete(id);
}

app.get('/ecac/tarefa/:id', autenticar, (req, res) => {
  const t = tarefas.get(req.params.id);
  if (!t) return res.status(404).json({ sucesso: false, erro: 'Protocolo desconhecido ou expirado' });
  res.json({
    sucesso: t.estado !== 'erro',
    estado: t.estado,
    segundos: Math.round(((t.fim || Date.now()) - t.inicio) / 1000),
    dados: t.dados || null,
    erro: t.erro || null,
    consultadoEm: t.consultadoEm || null,
  });
});

app.post('/ecac/consultar', autenticar, async (req, res) => {
  const { pfxBase64, pfxSenha, cnpj, assincrono } = req.body;
  if (!pfxBase64 || !pfxSenha) return res.status(400).json({ sucesso: false, erro: 'pfxBase64 e pfxSenha obrigatorios' });
  const pfxPath = '/tmp/cert_' + crypto.randomUUID() + '.pfx';
  let pfxUsado = pfxPath;
  console.log('[' + new Date().toISOString() + '] v7.7 Consulta CNPJ ' + (cnpj || '') + (assincrono ? ' (assincrona)' : ''));

  const trabalho = async () => {
    try {
      fs.writeFileSync(pfxPath, Buffer.from(pfxBase64, 'base64'));
      pfxUsado = modernizarPfx(pfxPath, pfxSenha);
      return await consultarECAC(pfxUsado, pfxSenha);
    } finally {
      try { fs.unlinkSync(pfxPath); } catch {}
      if (pfxUsado !== pfxPath) { try { fs.unlinkSync(pfxUsado); } catch {} }
    }
  };

  if (assincrono) {
    limparTarefasVelhas();
    const id = crypto.randomUUID();
    const inicio = Date.now();
    tarefas.set(id, { estado: 'rodando', inicio: inicio });
    res.status(202).json({ sucesso: true, estado: 'rodando', protocolo: id });
    trabalho().then(
      function (dados) {
        tarefas.set(id, { estado: 'pronto', inicio: inicio, fim: Date.now(), dados: dados, consultadoEm: new Date().toISOString() });
        console.log('[tarefa] pronta em ' + Math.round((Date.now() - inicio) / 1000) + 's');
      },
      function (e) {
        console.error('[ERRO]', e.message);
        tarefas.set(id, { estado: 'erro', inicio: inicio, fim: Date.now(), erro: e.message });
      }
    );
    return;
  }

  try {
    const resultado = await trabalho();
    res.json({ sucesso: true, dados: resultado, consultadoEm: new Date().toISOString() });
  } catch (e) {
    console.error('[ERRO]', e.message);
    res.status(500).json({ sucesso: false, erro: e.message });
  }
});

async function consultarECAC(pfxPath, senha) {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      // O ORIGIN QUE FALTAVA ERA O QUE IMPORTA. O gov.br nao pede o
      // certificado em acesso.gov.br nem em sso.acesso.gov.br: ele manda o
      // navegador para certificado.sso.acesso.gov.br, e o handshake mTLS
      // acontece LA. Como esse host nao estava nesta lista, o Playwright
      // nao oferecia certificado nenhum, o gov.br respondia "Certificado
      // digital nao encontrado" e o scraper terminava com autenticado=false
      // -- que chegava na tela como "Autenticacao pendente" e, pior, como
      // "situacao regular", porque silencio era lido como ausencia de
      // divida. Conferido em 25/12/2026 abrindo o endereco na mao: ele
      // existe, responde, e pede o certificado.
      // O Playwright casa origin por igualdade exata, sem curinga, entao
      // cada host vai escrito por extenso.
      clientCertificates: [
        { origin: 'https://certificado.sso.acesso.gov.br', pfxPath, passphrase: senha },
        { origin: 'https://acesso.gov.br', pfxPath, passphrase: senha },
        { origin: 'https://sso.acesso.gov.br', pfxPath, passphrase: senha },
        { origin: 'https://cav.receita.fazenda.gov.br', pfxPath, passphrase: senha },
      ],
      viewport: { width: 1366, height: 768 },
      locale: 'pt-BR',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });

    let oauthUrl = null;
    context.on('request', req => {
      const url = req.url();
      if (url.includes('sso.acesso.gov.br') || (url.includes('acesso.gov.br') && (url.includes('authorize') || url.includes('oauth') || url.includes('login')))) {
        if (!oauthUrl) oauthUrl = url;
      }
    });

    const page = await context.newPage();
    let diagX509 = null;

    // O CAMINHO CURTO E POR CAUSA DO RELOGIO. A edge function que chama
    // este scraper e cortada em volta de 150 s e devolve HTTP 546 -- foi
    // o que aconteceu no primeiro teste da 7.5.0, que nem chegou a gravar
    // resultado. O percurso antigo abria tres paginas so pra descobrir o
    // endereco do login (pagina da Receita -> link do certificado ->
    // oauth), e cada uma podia custar 30 s de timeout sozinha. A tela de
    // login do e-CAC ja redireciona pro gov.br por conta propria, entao
    // uma pagina basta e sobra tempo pro que interessa.

    if (!oauthUrl) {
      await page.goto('https://cav.receita.fazenda.gov.br/autenticacao/login', { waitUntil: 'load', timeout: 25000 });
      await page.waitForTimeout(4000);
      for (const sel of ['button', '[role="button"]']) {
        try {
          const btns = await page.locator(sel).all();
          for (const btn of btns) {
            const txt = (await btn.textContent() || '').toLowerCase();
            if (txt.includes('entrar') || txt.includes('gov') || txt.includes('login')) { await btn.click(); await page.waitForTimeout(3000); break; }
          }
        } catch {}
      }
    }

    if (!oauthUrl) {
      const nonce = crypto.randomBytes(16).toString('hex');
      const state = crypto.randomBytes(16).toString('hex');
      oauthUrl = 'https://sso.acesso.gov.br/authorize?response_type=code&client_id=cav.receita.fazenda.gov.br&scope=openid+profile+email+govbr_confiabilidades&redirect_uri=https%3A%2F%2Fcav.receita.fazenda.gov.br%2Fautenticacao%2Fcallback%2Fgovbr&nonce=' + nonce + '&state=' + state;
    }

    if (!page.url().includes('acesso.gov.br')) {
      await page.goto(oauthUrl, { waitUntil: 'load', timeout: 20000 });
      await page.waitForTimeout(2000);
    }

    if (page.url().includes('acesso.gov.br')) {
      await page.waitForTimeout(2000);

      // O X509 VEM PRIMEIRO, E A RAZAO E CONCRETA. Em 25/12/2026 o
      // diagnostico mostrou onde o robo morria: na PRIMEIRA tela do gov.br,
      // a que pede o numero do CPF, com "Nao foi possivel validar o
      // hCaptcha. Tente novamente. (FERL0010000)". O certificado nunca foi
      // recusado -- nunca chegou a ser pedido, porque o captcha fica antes.
      // Aqui nao se mexe no captcha. O que se faz e usar a porta que nao
      // tem captcha: o login por certificado do gov.br tem endereco proprio
      // e, aberto na mao sem certificado instalado, responde "Certificado
      // digital nao encontrado" direto, sem passar pela tela de CPF. A
      // sessao OAuth ja esta nos cookies, entao da pra entrar por ali.
      // Se nao der, cai no caminho antigo e o diagnostico conta o que houve.
      // O QUE A PORTA DO CERTIFICADO RESPONDEU FICA REGISTRADO. Na 7.7.0
      // a consulta rodou inteira pela primeira vez e terminou na tela de
      // CPF do gov.br, com o hCaptcha reclamando -- o que nao diz se o
      // x509 foi tentado e recusou o certificado, ou se nem chegou a
      // pedi-lo. Sao coisas diferentes: a primeira tem conserto deste
      // lado, a segunda nao. Entao o que aparecer nessa pagina volta na
      // resposta, do mesmo jeito que o diagnostico final.
      try {
        console.log('[auth] tentando o x509 antes da tela de CPF');
        await page.goto('https://certificado.sso.acesso.gov.br/login', { waitUntil: 'load', timeout: 20000 });
        await page.waitForTimeout(3000);
        console.log('[auth] apos x509: ' + page.url().slice(0, 80));
        let txtX = '';
        try { txtX = ((await page.locator('body').textContent()) || '').replace(/\s+/g, ' ').trim(); } catch (e2) {}
        diagX509 = { url: page.url(), trecho: txtX.slice(0, 400) };
      } catch (e) {
        console.log('[auth] x509 falhou: ' + (e && e.message ? e.message : String(e)));
        diagX509 = { url: page.url(), erro: (e && e.message ? e.message : String(e)).slice(0, 200) };
      }

      let foiPeloBotao = page.url().indexOf('cav.receita.fazenda.gov.br') >= 0;
      if (!foiPeloBotao) for (const sel of ['text=Certificado Digital', 'button:has-text("Certificado")', 'a:has-text("Certificado")']) {
        try {
          const el = page.locator(sel).first();
          if (await el.isVisible({ timeout: 2000 })) { await el.click(); foiPeloBotao = true; break; }
        } catch {}
      }
      // Nao depender do botao. A tela do gov.br muda de layout sem aviso, e
      // quando o botao nao e encontrado o scraper antigo simplesmente ficava
      // parado no login ate o timeout, sem dizer por que. O caminho do
      // certificado tem endereco proprio e a sessao OAuth ja esta nos
      // cookies, entao da pra ir direto.
      if (!foiPeloBotao) {
        // Nao repetir a ida ao x509: ela ja aconteceu dez linhas acima.
        // Era uma segunda viagem de ate 30 s que nao mudava nada.
        console.log('[auth] botao de certificado nao encontrado; o x509 ja foi tentado');
      }
      await page.waitForTimeout(2000);
      // Esta e a resposta do gov.br quando o handshake nao apresentou
      // certificado. Dizer isso por extenso vale mais do que um
      // autenticado=false mudo: aponta o problema em uma linha de log.
      try {
        const corpo = ((await page.locator('body').textContent()) || '');
        if (corpo.indexOf('Certificado digital') >= 0 && corpo.indexOf('encontrado') >= 0) {
          console.log('[auth] gov.br NAO recebeu o certificado no handshake (x509 recusou)');
        }
      } catch (e) {}
      // 15 s, nao 90. Se o x509 funcionou, o redirecionamento vem em
      // segundos; se nao funcionou, esperar um minuto e meio parado na
      // mesma tela so queima o tempo que a edge function tem pra viver.
      try { await page.waitForURL(/cav\.receita\.fazenda\.gov\.br(?!.*login)/, { timeout: 15000 }); } catch {}
    }

    const urlFinal = page.url();
    const autenticado = urlFinal.includes('cav.receita.fazenda.gov.br') && !urlFinal.includes('login') && !urlFinal.includes('Error');

    // O DIAGNOSTICO VAI NA RESPOSTA, NAO SO NO LOG. Enquanto "por que nao
    // autenticou" vivia apenas no console do Render, quem olhava pelo Orbi
    // via um "Autenticacao pendente" mudo e nao tinha como saber se o
    // problema era certificado, captcha, layout ou tempo. Agora volta junto.
    let textoFinal = '';
    try { textoFinal = ((await page.locator('body').textContent()) || '').replace(/\s+/g, ' ').trim(); } catch (e) {}
    const diagnostico = {
      urlFinal,
      tituloFinal: await page.title().catch(function () { return ''; }),
      certificadoRecusado: textoFinal.indexOf('Certificado digital') >= 0 && textoFinal.indexOf('encontrado') >= 0,
      temCaptcha: textoFinal.toLowerCase().indexOf('captcha') >= 0,
      pedeCpf: /informe seu cpf|digite seu cpf|seu cpf/i.test(textoFinal),
      trechoTela: textoFinal.slice(0, 600),
      x509: diagX509,
    };
    console.log('[auth] diagnostico ' + JSON.stringify({ url: urlFinal, cert: diagnostico.certificadoRecusado, captcha: diagnostico.temCaptcha, cpf: diagnostico.pedeCpf }));

    const dados = await extrairDados(context, autenticado);
    dados.diagnosticoAuth = diagnostico;
    return dados;
  } finally {
    await browser.close();
  }
}

async function extrairDados(context, autenticado) {
  const dados = {};
  if (autenticado) {
    const paginas = [
      { nome: 'situacaoFiscal', url: 'https://cav.receita.fazenda.gov.br/eCAC/servicos/situacaofiscal' },
      { nome: 'debitos', url: 'https://cav.receita.fazenda.gov.br/eCAC/servicos/dividas' },
      { nome: 'caixaPostal', url: 'https://cav.receita.fazenda.gov.br/eCAC/servicos/caixapostal' },
      { nome: 'declaracoes', url: 'https://cav.receita.fazenda.gov.br/eCAC/servicos/declaracoes' },
    ];
    for (const { nome, url } of paginas) dados[nome] = await extrairPagina(context, url, nome);
  } else {
    dados.statusAuth = { sucesso: false, conteudo: 'Autenticação pendente.' };
  }
  return dados;
}

async function extrairPagina(context, url, nome) {
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(2000);
    const titulo = await page.title();
    const conteudo = ((await page.locator('body').textContent()) || '').trim();
    return { sucesso: true, titulo, urlFinal: page.url(), conteudo: conteudo.substring(0, 5000) };
  } catch (e) {
    return { sucesso: false, erro: e.message };
  } finally {
    await page.close();
  }
}

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log('Orbi e-CAC Scraper v7.1 (stealth) porta ' + PORT));
