// Templates des emails transactionnels, envoyés via Resend.
//
// Design : Inter / stack système, largeur max 600px, layout en tables (seul
// format fiable sur Outlook & consorts).
//
// Marque : lue dans l'environnement Convex, jamais écrite en dur, et
// remplaçable par le client (logo, couleur, signature) — voir withBrand().
// Chaque instance porte ainsi sa propre identité sans dupliquer une ligne de
// template.
//
// Sécurité : toute chaîne venant de l'utilisateur DOIT passer par escapeHtml()
// avant interpolation, sous peine d'injection HTML dans les emails hôte.

// ============================================================
// Marque — configurable par instance
// ============================================================

export const BRAND_NAME = process.env.BRAND_NAME?.trim() || "Mycall";
// Pas de slogan par défaut : un slogan non choisi vaut mieux absent que
// générique. Une instance qui en veut un le déclare. Ça évite aussi de devoir
// poser une valeur vide pour le supprimer — ce que la CLI Convex refuse.
const BRAND_TAGLINE = process.env.BRAND_TAGLINE?.trim() ?? "";
// Couleur d'accent : boutons, liens, logo. Doit rester sombre — le texte des
// boutons est blanc.
const BRAND_COLOR = normalizeHex(process.env.BRAND_COLOR) ?? "#192A3B";

// Accepte "#RGB", "#RRGGBB" ou sans dièse ; renvoie null si la valeur est
// inexploitable, pour retomber sur la couleur par défaut plutôt que de
// produire du CSS cassé dans un email déjà parti.
function normalizeHex(input: string | undefined): string | null {
	const raw = input?.trim().replace(/^#/, "");
	if (!raw) return null;
	if (/^[0-9a-fA-F]{3}$/.test(raw)) {
		const [r, g, b] = raw;
		return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
	}
	if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toUpperCase()}`;
	return null;
}

function hexToRgb(hex: string): [number, number, number] {
	const n = Number.parseInt(hex.slice(1), 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// Éclaircit une couleur vers le blanc — utilisé pour le dégradé d'en-tête,
// afin qu'il reste cohérent quelle que soit la couleur de marque choisie.
function lighten(hex: string, ratio: number): string {
	const [r, g, b] = hexToRgb(hex);
	const mix = (c: number) => Math.round(c + (255 - c) * ratio);
	return `#${[mix(r), mix(g), mix(b)]
		.map((c) => c.toString(16).padStart(2, "0"))
		.join("")
		.toUpperCase()}`;
}

// ============================================================
// Marque appliquée au rendu
// ============================================================
//
// Les valeurs d'environnement ci-dessus sont le défaut. Le client peut les
// remplacer depuis Paramètres → Emails (logo, couleur, signature) : chaque
// rendu est alors exécuté dans withBrand(), qui pose la marque le temps d'un
// appel synchrone puis la rétablit — aucun rendu ne peut en voir un autre.

export interface EmailBrand {
	name: string;
	color: string;
	tagline: string;
	logoUrl: string | null;
}

const ENV_BRAND: EmailBrand = {
	name: BRAND_NAME,
	color: BRAND_COLOR,
	tagline: BRAND_TAGLINE,
	logoUrl: null,
};

let brand: EmailBrand = ENV_BRAND;

// Couleur posée à l'installation de l'instance — celle qui s'applique tant que
// le client n'en choisit pas une autre.
export const DEFAULT_BRAND_COLOR = BRAND_COLOR;

export function withBrand<T>(
	overrides: Partial<EmailBrand> | null | undefined,
	render: () => T,
): T {
	const previous = brand;
	brand = {
		name: overrides?.name?.trim() || ENV_BRAND.name,
		color: normalizeHex(overrides?.color ?? undefined) ?? ENV_BRAND.color,
		tagline: overrides?.tagline ?? ENV_BRAND.tagline,
		logoUrl: overrides?.logoUrl ?? null,
	};
	try {
		return render();
	} finally {
		brand = previous;
	}
}

// Contraste avec le texte blanc des boutons (WCAG). En dessous de 3, le
// libellé d'un bouton devient illisible.
export function contrastWithWhite(hex: string): number | null {
	const norm = normalizeHex(hex);
	if (!norm) return null;
	const channel = (c: number) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	const [r, g, b] = hexToRgb(norm);
	const lum = 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
	return 1.05 / (lum + 0.05);
}

export { normalizeHex };

// En-tête : le logo s'il y en a un, sinon le nom en toutes lettres.
function brandHeader(): string {
	if (brand.logoUrl) {
		return `<img src="${escapeHtml(brand.logoUrl)}" alt="${escapeHtml(brand.name)}" style="display:block;margin:0 auto;max-height:56px;max-width:220px;height:auto;width:auto;border:0">`;
	}
	return `<span style="display:inline-block;font-size:22px;font-weight:800;letter-spacing:-0.04em;color:${brand.color}">${escapeHtml(brand.name)}</span>`;
}

function brandShadow(alpha: number): string {
	const [r, g, b] = hexToRgb(brand.color);
	return `rgba(${r},${g},${b},${alpha})`;
}

// ============================================================
// Helpers
// ============================================================

export function escapeHtml(input: string | undefined | null): string {
	if (!input) return "";
	return String(input)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

// « mercredi 23 septembre à 12h35 ». L'année n'apparaît que si elle diffère de
// l'année en cours (un rendez-vous de janvier pris en décembre), seul cas où
// elle lève une ambiguïté.
export function formatDateFR(ts: number, timezone: string): string {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("fr-FR", {
			weekday: "long",
			day: "numeric",
			month: "long",
			year: "numeric",
			hour: "numeric",
			minute: "2-digit",
			hourCycle: "h23",
			timeZone: timezone,
		})
			.formatToParts(new Date(ts))
			.map((p) => [p.type, p.value]),
	);
	const currentYear = new Intl.DateTimeFormat("fr-FR", {
		year: "numeric",
		timeZone: timezone,
	}).format(new Date());
	const year = parts.year !== currentYear ? ` ${parts.year}` : "";
	return `${parts.weekday} ${parts.day} ${parts.month}${year} à ${parts.hour}h${parts.minute}`;
}

// Base layout — shared chrome for all templates
function baseLayout(content: string): string {
	return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <title>${escapeHtml(brand.name)}</title>
</head>
<body style="margin:0;padding:0;background:#F4F6F8;font-family:'Inter',-apple-system,'Helvetica Neue',Arial,sans-serif">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6F8;min-height:100vh">
    <tr>
      <td align="center" style="padding:40px 16px 56px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px">

          <!-- Logo header -->
          <tr>
            <td align="center" style="padding:0 0 28px">
              ${brandHeader()}
            </td>
          </tr>

          <!-- Card -->
          <tr>
            <td style="background:#FFFFFF;border-radius:20px;border:1px solid #E2E8F0;box-shadow:0 4px 24px ${brandShadow(0.08)},0 1px 4px ${brandShadow(0.06)};overflow:hidden">
              <!-- Bandeau de marque -->
              <div style="height:4px;background:linear-gradient(90deg,${brand.color} 0%,${lighten(brand.color, 0.25)} 50%,${lighten(brand.color, 0.6)} 100%)"></div>
              <!-- Body -->
              <div style="padding:40px 40px 36px">
                ${content}
              </div>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td align="center" style="padding:28px 0 0">
              <p style="margin:0 0 4px;font-size:11px;color:#94A3B8;letter-spacing:0.12em;text-transform:uppercase">${escapeHtml(brand.name)}</p>
              ${brand.tagline ? `<p style="margin:0;font-size:11px;color:#CBD5E1">${escapeHtml(brand.tagline)}</p>` : ""}
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// Bouton principal, à la couleur de la marque
function ctaButton(label: string, url: string): string {
	return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:28px 0 8px">
  <tr>
    <td align="center">
      <a href="${url}" style="display:inline-block;background:${brand.color};color:#FFFFFF;padding:13px 32px;border-radius:10px;text-decoration:none;font-size:14px;font-weight:600;letter-spacing:0.01em;box-shadow:0 4px 14px ${brandShadow(0.35)}">${label}</a>
    </td>
  </tr>
</table>`;
}

// Lien secondaire / discret
function secondaryLink(label: string, url: string): string {
	return `<a href="${url}" style="color:${brand.color};text-decoration:underline;font-size:13px;font-weight:500">${label}</a>`;
}

// Texte saisi dans l'éditeur → HTML. Le HTML est échappé (une apostrophe ou un
// chevron ne doit pas casser le rendu), une ligne vide sépare les paragraphes,
// et les adresses web deviennent des liens cliquables.
export function textToHtml(text: string): string {
	return escapeHtml(text.trim())
		.split(/\n{2,}/)
		.map((p) => {
			const withLinks = p.replace(
				/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g,
				(url) =>
					`<a href="${url}" style="color:${brand.color};word-break:break-all">${url}</a>`,
			);
			return `<p style="margin:0 0 16px;font-size:15px;color:#334155;line-height:1.7">${withLinks.replace(/\n/g, "<br>")}</p>`;
		})
		.join("\n");
}

// Titre et introduction personnalisés, qui remplacent ceux par défaut.
export interface CustomIntro {
	heading: string;
	bodyHtml: string;
}

function introBlock(
	defaultHeading: string,
	defaultIntro: string,
	custom: CustomIntro | undefined,
): string {
	const heading = custom ? escapeHtml(custom.heading) : defaultHeading;
	const body = custom
		? `<div style="margin:0 0 12px">${custom.bodyHtml}</div>`
		: `<p style="margin:0 0 28px;font-size:14px;color:#64748B;line-height:1.6">${defaultIntro}</p>`;
	return `
${heading ? `<h1 style="margin:0 0 8px;font-size:24px;font-weight:700;color:#0F172A;letter-spacing:-0.02em">${heading}</h1>` : ""}
${body}`;
}

// Encadré d'information (date, événement, etc.)
function infoBlock(lines: string[]): string {
	return `
<div style="background:#F1F5F9;border:1px solid #E2E8F0;border-radius:12px;padding:20px 22px;margin:24px 0">
  ${lines.join("\n  ")}
</div>`;
}

// ============================================================
// 1. Booking confirmation — prospect
// ============================================================

export interface BookingConfirmationArgs {
	prospectName: string;
	prospectFirstName: string;
	eventName: string;
	dateTime: string; // pre-formatted
	hostName: string | null;
	meetUrl?: string | null;
	cancelUrl: string;
	rescheduleUrl: string;
	// Liens d'ajout à l'agenda. Le .ics joint couvre tous les clients, mais
	// demande d'ouvrir une pièce jointe ; ces liens font l'ajout en un clic.
	googleCalUrl?: string;
	outlookCalUrl?: string;
	custom?: CustomIntro;
}

// Ligne « Ajouter à mon agenda ». Depuis que Google ne notifie plus le
// prospect, c'est le seul chemin qui met le rendez-vous dans son agenda —
// il mérite donc d'être visible, pas enterré dans une pièce jointe.
function addToCalendarBlock(
	googleCalUrl?: string,
	outlookCalUrl?: string,
): string {
	if (!googleCalUrl && !outlookCalUrl) return "";
	const links = [
		googleCalUrl ? secondaryLink("Google Agenda", googleCalUrl) : "",
		outlookCalUrl ? secondaryLink("Outlook", outlookCalUrl) : "",
	].filter(Boolean);

	return `
<div style="background:#F1F5F9;border:1px solid #E2E8F0;border-radius:12px;padding:14px 18px;margin:20px 0 0;text-align:center">
  <p style="margin:0 0 6px;font-size:13px;font-weight:600;color:#1E293B">Ajoutez ce rendez-vous à votre agenda</p>
  <p style="margin:0;font-size:13px;color:#64748B;line-height:1.7">
    ${links.join("&nbsp;&nbsp;·&nbsp;&nbsp;")}
  </p>
  <p style="margin:6px 0 0;font-size:11px;color:#94A3B8">Autre agenda&nbsp;: ouvrez le fichier joint à cet email.</p>
</div>`;
}

export function bookingConfirmationTemplate(
	args: BookingConfirmationArgs,
): string {
	const {
		prospectFirstName,
		eventName,
		dateTime,
		hostName,
		meetUrl,
		cancelUrl,
		rescheduleUrl,
		googleCalUrl,
		outlookCalUrl,
		custom,
	} = args;

	const meetSection = meetUrl
		? `<p style="margin:16px 0 0;font-size:14px;color:#64748B;line-height:1.6">
        <strong style="color:#1E293B">Lien de réunion&nbsp;:</strong><br>
        <a href="${meetUrl}" style="color:${brand.color};word-break:break-all">${meetUrl}</a>
      </p>`
		: `<p style="margin:16px 0 0;font-size:13px;color:#94A3B8;line-height:1.6">Le lien de réunion vous sera transmis avant le rendez-vous.</p>`;

	const hostLine = hostName
		? `<p style="margin:4px 0 0;font-size:13px;color:#64748B">Avec <strong style="color:#1E293B">${escapeHtml(hostName)}</strong></p>`
		: "";

	const content = `
${introBlock("Rendez-vous confirmé", `Bonjour ${escapeHtml(prospectFirstName)}, votre rendez-vous est bien enregistré.`, custom)}

${infoBlock([
	`<p style="margin:0;font-size:16px;font-weight:600;color:#1E293B">${escapeHtml(eventName)}</p>`,
	hostLine,
	`<p style="margin:8px 0 0;font-size:14px;color:#475569">${escapeHtml(dateTime)}</p>`,
	meetSection,
])}

${ctaButton("Voir mes informations de rendez-vous", meetUrl ?? rescheduleUrl)}

${addToCalendarBlock(googleCalUrl, outlookCalUrl)}

<p style="margin:20px 0 0;font-size:13px;color:#94A3B8;line-height:1.7;text-align:center">
  Besoin de changer ? &nbsp;${secondaryLink("Reprogrammer", rescheduleUrl)}&nbsp;&nbsp;·&nbsp;&nbsp;${secondaryLink("Annuler", cancelUrl)}
</p>`;

	return baseLayout(content);
}

// ============================================================
// 2. Host notification — internal team member
// ============================================================

export interface HostNotificationArgs {
	hostName: string | null;
	prospectName: string;
	eventName: string;
	dateTime: string;
	meetUrl?: string | null;
	prospectEmail?: string | null;
	prospectPhone: string;
	customAnswers?: Record<string, string>;
	dashboardUrl: string;
}

export function hostNotificationTemplate(args: HostNotificationArgs): string {
	const {
		hostName,
		prospectName,
		eventName,
		dateTime,
		meetUrl,
		prospectEmail,
		prospectPhone,
		customAnswers,
		dashboardUrl,
	} = args;

	const greeting = hostName ? `Bonjour ${escapeHtml(hostName)},` : "Bonjour,";

	const meetSection = meetUrl
		? `<p style="margin:12px 0 0;font-size:13px;color:#64748B">
        <strong style="color:#1E293B">Meet&nbsp;:</strong>
        <a href="${meetUrl}" style="color:${brand.color};margin-left:6px">${meetUrl}</a>
      </p>`
		: "";

	const answersSection =
		customAnswers && Object.keys(customAnswers).length > 0
			? `
<div style="margin:24px 0 0">
  <p style="margin:0 0 10px;font-size:13px;font-weight:600;color:#475569;text-transform:uppercase;letter-spacing:0.06em">Réponses du formulaire</p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    ${Object.entries(customAnswers)
			.map(
				([q, a]) => `
    <tr>
      <td style="padding:8px 12px;font-size:13px;color:#64748B;vertical-align:top;width:40%;border-bottom:1px solid #E2E8F0">${escapeHtml(q)}</td>
      <td style="padding:8px 12px;font-size:13px;color:#1E293B;vertical-align:top;border-bottom:1px solid #E2E8F0">${escapeHtml(a)}</td>
    </tr>`,
			)
			.join("")}
  </table>
</div>`
			: "";

	const content = `
<h1 style="margin:0 0 8px;font-size:24px;font-weight:700;color:#0F172A;letter-spacing:-0.02em">Nouveau rendez-vous</h1>
<p style="margin:0 0 28px;font-size:14px;color:#64748B;line-height:1.6">${escapeHtml(greeting)} un prospect vient de réserver.</p>

${infoBlock([
	`<p style="margin:0;font-size:16px;font-weight:600;color:#1E293B">${escapeHtml(prospectName)}</p>`,
	prospectEmail
		? `<p style="margin:4px 0 0;font-size:13px;color:#64748B">${escapeHtml(prospectEmail)}</p>`
		: "",
	`<p style="margin:2px 0 0;font-size:13px;color:#64748B">${escapeHtml(prospectPhone)}</p>`,
	`<p style="margin:10px 0 0;font-size:14px;color:#475569"><strong style="color:#1E293B">${escapeHtml(eventName)}</strong> — ${escapeHtml(dateTime)}</p>`,
	meetSection,
])}

${answersSection}

${ctaButton(`Ouvrir dans ${brand.name}`, dashboardUrl)}`;

	return baseLayout(content);
}

// ============================================================
// 3. Reminder H-2 — prospect
// ============================================================

export interface ReminderArgs {
	prospectFirstName: string;
	eventName: string;
	dateTime: string;
	hostName: string | null;
	meetUrl?: string | null;
	cancelUrl: string;
	custom?: CustomIntro;
}

export function reminderTemplate(args: ReminderArgs): string {
	const {
		prospectFirstName,
		eventName,
		dateTime,
		hostName,
		meetUrl,
		cancelUrl,
		custom,
	} = args;

	const meetSection = meetUrl
		? ctaButton("Rejoindre la réunion", meetUrl)
		: `<p style="margin:20px 0;font-size:13px;color:#94A3B8;text-align:center">Le lien de réunion vous sera transmis avant le rendez-vous.</p>`;

	const hostLine = hostName
		? `<p style="margin:4px 0 0;font-size:13px;color:#64748B">Avec <strong style="color:#1E293B">${escapeHtml(hostName)}</strong></p>`
		: "";

	const content = `
${introBlock("Rappel — dans 2 heures", `Bonjour ${escapeHtml(prospectFirstName)}, votre rendez-vous approche.`, custom)}

${infoBlock([
	`<p style="margin:0;font-size:16px;font-weight:600;color:#1E293B">${escapeHtml(eventName)}</p>`,
	hostLine,
	`<p style="margin:8px 0 0;font-size:14px;color:#475569">${escapeHtml(dateTime)}</p>`,
])}

${meetSection}

<p style="margin:16px 0 0;font-size:13px;color:#94A3B8;line-height:1.7;text-align:center">
  Vous ne pouvez plus venir ? &nbsp;${secondaryLink("Annuler le rendez-vous", cancelUrl)}
</p>`;

	return baseLayout(content);
}

// ============================================================
// 4. Cancellation — prospect
// ============================================================

export interface CancellationArgs {
	prospectFirstName: string;
	eventName: string;
	dateTime: string;
	reason?: string | null;
	rescheduleUrl?: string | null;
	custom?: CustomIntro;
}

export function cancellationTemplate(args: CancellationArgs): string {
	const {
		prospectFirstName,
		eventName,
		dateTime,
		reason,
		rescheduleUrl,
		custom,
	} = args;

	const reasonLine = reason
		? `<p style="margin:10px 0 0;font-size:13px;color:#64748B;font-style:italic">Motif&nbsp;: ${escapeHtml(reason)}</p>`
		: "";

	const rescheduleSection = rescheduleUrl
		? ctaButton("Prendre un nouveau rendez-vous", rescheduleUrl)
		: "";

	const content = `
${introBlock("Rendez-vous annulé", `Bonjour ${escapeHtml(prospectFirstName)}, votre rendez-vous a bien été annulé.`, custom)}

${infoBlock([
	`<p style="margin:0;font-size:15px;font-weight:600;color:#1E293B">${escapeHtml(eventName)}</p>`,
	`<p style="margin:6px 0 0;font-size:14px;color:#475569">${escapeHtml(dateTime)}</p>`,
	reasonLine,
])}

${rescheduleSection}

<p style="margin:24px 0 0;font-size:13px;color:#94A3B8;line-height:1.7;text-align:center">Si vous avez des questions, n'hésitez pas à nous contacter.</p>`;

	return baseLayout(content);
}

// ============================================================
// 5. Reschedule — prospect
// ============================================================

export interface RescheduleArgs {
	prospectFirstName: string;
	eventName: string;
	oldDateTime: string;
	newDateTime: string;
	hostName: string | null;
	meetUrl?: string | null;
	cancelUrl: string;
	custom?: CustomIntro;
}

export function rescheduleTemplate(args: RescheduleArgs): string {
	const {
		prospectFirstName,
		eventName,
		oldDateTime,
		newDateTime,
		hostName,
		meetUrl,
		cancelUrl,
		custom,
	} = args;

	const hostLine = hostName
		? `<p style="margin:4px 0 0;font-size:13px;color:#64748B">Avec <strong style="color:#1E293B">${escapeHtml(hostName)}</strong></p>`
		: "";

	const meetSection = meetUrl
		? `<p style="margin:12px 0 0;font-size:13px;color:#64748B">
        <strong style="color:#1E293B">Meet&nbsp;:</strong>
        <a href="${meetUrl}" style="color:${brand.color};margin-left:6px">${meetUrl}</a>
      </p>`
		: "";

	const content = `
${introBlock("Rendez-vous replanifié", `Bonjour ${escapeHtml(prospectFirstName)}, votre rendez-vous a été déplacé.`, custom)}

<div style="background:#FFF7ED;border:1px solid #FED7AA;border-radius:12px;padding:14px 18px;margin:0 0 16px">
  <p style="margin:0;font-size:12px;font-weight:600;color:#9A3412;text-transform:uppercase;letter-spacing:0.06em">Ancien créneau</p>
  <p style="margin:4px 0 0;font-size:14px;color:#7C2D12;text-decoration:line-through">${escapeHtml(oldDateTime)}</p>
</div>

${infoBlock([
	`<p style="margin:0;font-size:12px;font-weight:600;color:#1D4ED8;text-transform:uppercase;letter-spacing:0.06em">Nouveau créneau</p>`,
	`<p style="margin:4px 0 0;font-size:16px;font-weight:600;color:#1E293B">${escapeHtml(newDateTime)}</p>`,
	`<p style="margin:6px 0 0;font-size:14px;color:#475569">${escapeHtml(eventName)}</p>`,
	hostLine,
	meetSection,
])}

${ctaButton("Voir mon rendez-vous", meetUrl ?? cancelUrl)}

<p style="margin:20px 0 0;font-size:13px;color:#94A3B8;line-height:1.7;text-align:center">
  ${secondaryLink("Annuler le rendez-vous", cancelUrl)}
</p>`;

	return baseLayout(content);
}

// ============================================================
// 6. Invitation — nouveau membre de l'équipe
// ============================================================

export interface InvitationArgs {
	inviterName: string | null;
	roleLabel: string;
	roleDescription: string;
	eventNames: string[];
	signupUrl: string;
	expiresLabel: string;
}

export function invitationTemplate(args: InvitationArgs): string {
	const {
		inviterName,
		roleLabel,
		roleDescription,
		eventNames,
		signupUrl,
		expiresLabel,
	} = args;

	const eventsLine =
		eventNames.length > 0
			? `<p style="margin:14px 0 0;font-size:12px;font-weight:600;color:#475569;text-transform:uppercase;letter-spacing:0.06em">Vos rendez-vous</p>
<p style="margin:6px 0 0;font-size:14px;color:#1E293B;line-height:1.6">${eventNames.map(escapeHtml).join("<br>")}</p>`
			: "";

	const invitedBy = inviterName
		? `${escapeHtml(inviterName)} vous invite à rejoindre`
		: "Vous êtes invité·e à rejoindre";

	const content = `
<h1 style="margin:0 0 8px;font-size:24px;font-weight:700;color:#0F172A;letter-spacing:-0.02em">Invitation à rejoindre ${escapeHtml(brand.name)}</h1>
<p style="margin:0 0 28px;font-size:14px;color:#64748B;line-height:1.6">${invitedBy} l'espace de travail ${escapeHtml(brand.name)}.</p>

${infoBlock([
	`<p style="margin:0;font-size:12px;font-weight:600;color:#475569;text-transform:uppercase;letter-spacing:0.06em">Votre rôle</p>`,
	`<p style="margin:6px 0 0;font-size:16px;font-weight:600;color:#1E293B">${escapeHtml(roleLabel)}</p>`,
	`<p style="margin:6px 0 0;font-size:13px;color:#64748B;line-height:1.6">${escapeHtml(roleDescription)}</p>`,
	eventsLine,
])}

${ctaButton("Créer mon compte", signupUrl)}

<p style="margin:20px 0 0;font-size:13px;color:#94A3B8;line-height:1.7;text-align:center">
  Créez votre compte avec <strong style="color:#475569">cette adresse email</strong> — l'invitation n'est valable que pour elle.<br>
  Elle expire le ${escapeHtml(expiresLabel)}.
</p>`;

	return baseLayout(content);
}

// ============================================================
// 7. Lead abandonné — alerte interne à l'équipe
// ============================================================

export interface AbandonedLeadArgs {
	prospectName: string;
	prospectPhone: string | null;
	prospectEmail: string | null;
	eventName: string;
	capturedAtLabel: string;
	crmUrl: string;
}

export function abandonedLeadTemplate(args: AbandonedLeadArgs): string {
	const {
		prospectName,
		prospectPhone,
		prospectEmail,
		eventName,
		capturedAtLabel,
		crmUrl,
	} = args;

	const contactLines = [
		prospectPhone
			? `<p style="margin:4px 0 0;font-size:14px;color:#475569">${escapeHtml(prospectPhone)}</p>`
			: "",
		prospectEmail
			? `<p style="margin:2px 0 0;font-size:13px;color:#64748B">${escapeHtml(prospectEmail)}</p>`
			: "",
	].filter(Boolean);

	const content = `
<h1 style="margin:0 0 8px;font-size:24px;font-weight:700;color:#0F172A;letter-spacing:-0.02em">Formulaire abandonné</h1>
<p style="margin:0 0 28px;font-size:14px;color:#64748B;line-height:1.6">Ce prospect a laissé ses coordonnées sans réserver de créneau. Il est encore chaud — un appel maintenant a toutes ses chances.</p>

${infoBlock([
	`<p style="margin:0;font-size:16px;font-weight:600;color:#1E293B">${escapeHtml(prospectName)}</p>`,
	...contactLines,
	`<p style="margin:10px 0 0;font-size:13px;color:#64748B"><strong style="color:#1E293B">${escapeHtml(eventName)}</strong> — ${escapeHtml(capturedAtLabel)}</p>`,
])}

${ctaButton("Ouvrir le CRM", crmUrl)}`;

	return baseLayout(content);
}

// ============================================================
// 8. Étape de séquence — nurturing
// ============================================================
//
// Contrairement aux autres, cet email est COMMERCIAL et non transactionnel :
// le lien de désabonnement y est obligatoire, pas décoratif.

export interface SequenceStepArgs {
	bodyText: string;
	unsubscribeUrl: string;
}

export function sequenceStepTemplate(args: SequenceStepArgs): string {
	const { bodyText, unsubscribeUrl } = args;

	// Le corps est saisi en texte simple dans l'éditeur.
	const paragraphs = textToHtml(bodyText);

	const content = `
${paragraphs}

<div style="margin:32px 0 0;padding:16px 0 0;border-top:1px solid #E2E8F0;text-align:center">
  <p style="margin:0;font-size:12px;color:#94A3B8;line-height:1.6">
    Vous recevez cet email suite à votre demande de rendez-vous.<br>
    <a href="${unsubscribeUrl}" style="color:#94A3B8;text-decoration:underline">Ne plus recevoir ces emails</a>
  </p>
</div>`;

	return baseLayout(content);
}

// ============================================================
// Alerte — agenda Google injoignable
// ============================================================
//
// Le rendez-vous est bien pris, mais sans événement d'agenda ni lien de visio.
// Sans cet email, le défaut ne se découvre que lorsqu'un prospect se plaint de
// n'avoir reçu aucun lien, parfois plusieurs jours après.

export interface GoogleSyncAlertArgs {
	hostName: string | null;
	prospectName: string;
	eventName: string;
	dateTime: string;
	/** Ce qu'il faut faire, en français. */
	explanation: string;
	/** Message brut de Google, pour le diagnostic. */
	reason: string;
	settingsUrl: string;
}

export function googleSyncAlertTemplate(args: GoogleSyncAlertArgs): string {
	const {
		hostName,
		prospectName,
		eventName,
		dateTime,
		explanation,
		reason,
		settingsUrl,
	} = args;

	const greeting = hostName ? `Bonjour ${escapeHtml(hostName)},` : "Bonjour,";

	const content = `
<h1 style="margin:0 0 8px;font-size:24px;font-weight:700;color:#0F172A;letter-spacing:-0.02em">Rendez-vous sans agenda ni visio</h1>
<p style="margin:0 0 28px;font-size:14px;color:#64748B;line-height:1.6">${escapeHtml(greeting)} la réservation est bien enregistrée, mais Google Agenda a refusé de créer l'événement. Le prospect n'a donc <strong style="color:#1E293B">pas de lien de visio</strong>, et le créneau n'apparaît pas dans ton agenda.</p>

${infoBlock([
	`<p style="margin:0;font-size:16px;font-weight:600;color:#1E293B">${escapeHtml(prospectName)}</p>`,
	`<p style="margin:10px 0 0;font-size:14px;color:#475569"><strong style="color:#1E293B">${escapeHtml(eventName)}</strong> — ${escapeHtml(dateTime)}</p>`,
])}

<div style="margin:24px 0 0;padding:16px;border-radius:10px;background:#FEF3C7;border:1px solid #FCD34D">
  <p style="margin:0;font-size:14px;color:#78350F;line-height:1.6"><strong>À faire :</strong> ${escapeHtml(explanation)}</p>
</div>

<p style="margin:24px 0 0;font-size:13px;color:#64748B;line-height:1.6">Une fois corrigé, ce rendez-vous ne se recréera pas tout seul : ajoute-le à la main dans ton agenda, ou demande au prospect de le déplacer depuis son email de confirmation.</p>

<p style="margin:16px 0 0;font-size:12px;color:#94A3B8;line-height:1.5;font-family:monospace">${escapeHtml(reason)}</p>

${ctaButton("Vérifier la connexion Google", settingsUrl)}`;

	return baseLayout(content);
}
