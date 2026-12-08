"use node";

// emails.ts — Resend email actions for Phase 12.
//
// "use node" required for fetch() + Resend API calls.
// All send* are internalAction — not callable from the public API.
//
// The DB mutation (insertLogRow) lives in emailsInternal.ts because
// Convex mutations cannot be defined in "use node" files.
//
// Error contract: send failures are caught, logged to notificationLogs
// with status="failed", and NEVER re-thrown. A broken email MUST NOT
// crash the booking mutation or cron that triggered it.

// process is available at runtime in "use node" Convex actions
// but not picked up by the Convex tsconfig (types: []).
declare const process: { env: Record<string, string | undefined> };

import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { ActionCtx } from "./_generated/server";
import { internalAction } from "./_generated/server";
import { fillVariables } from "./lib/emailContent";
import {
	abandonedLeadTemplate,
	BRAND_NAME,
	escapeHtml,
	formatDateFR,
	hostNotificationTemplate,
	invitationTemplate,
	sequenceStepTemplate,
	withBrand,
	googleSyncAlertTemplate,
} from "./lib/emailTemplates";
import { buildIcs, googleCalendarUrl, outlookCalendarUrl } from "./lib/ics";
import {
	type ProspectEmailData,
	renderProspectEmail,
} from "./lib/prospectEmail";
import { extractAddress, extractName, senderFor } from "./lib/sender";

// Base des liens envoyés aux prospects (annulation, reprogrammation) et à
// l'équipe (accès au CRM). APP_BASE_URL est la variable posée à l'installation
// de chaque instance ; SITE_URL n'est gardée que par compatibilité. Sans repli
// sur APP_BASE_URL, une instance qui ne définit que la première enverrait des
// liens vers un domaine tiers — donc morts.
const SITE_URL = (
	process.env.APP_BASE_URL ??
	process.env.SITE_URL ??
	"http://localhost:3002"
).replace(/\/$/, "");

// ============================================================
// Envoi — Resend ou Brevo, never throws
// ============================================================

interface ResendResult {
	ok: boolean;
	messageId?: string;
	error?: string;
}

interface SendPayload {
	to: string;
	subject: string;
	html: string;
	// Pièces jointes (le .ics du rendez-vous) — contenu encodé en base64.
	attachments?: Array<{ filename: string; content: string }>;
	// Membre dont l'adresse d'envoi est utilisée (hôte du RDV, closer du lead).
	senderUser?: { name?: string; email?: string; senderEmail?: string } | null;
}

interface EmailConfig {
	provider: "resend" | "brevo";
	apiKey: string | null;
	from: string;
}

// Le fournisseur est celui choisi dans Intégrations (compte du client) ; à
// défaut, le compte Resend de l'instance. Envoi depuis l'adresse d'un membre
// quand il en a une : si le fournisseur la refuse, l'email repart depuis
// l'adresse par défaut — le prospect le reçoit quand même, et les réponses
// vont toujours au membre.
async function resendSend(
	ctx: ActionCtx,
	payload: SendPayload,
): Promise<ResendResult> {
	const config: EmailConfig = await ctx.runQuery(
		internal.emailSettings.getEmailConfigInternal,
		{},
	);
	if (!config.apiKey) {
		return { ok: false, error: "Aucun fournisseur d'email configuré" };
	}
	const sender = senderFor(payload.senderUser ?? null, config.from);
	const replyTo = sender?.replyTo;
	if (sender) {
		const first = await providerPost(config, payload, sender.from, replyTo);
		if (first.ok) return first;
		console.warn(
			`[emails] envoi refusé depuis ${sender.replyTo}, repli sur l'adresse par défaut`,
		);
	}
	return providerPost(config, payload, config.from, replyTo);
}

async function providerPost(
	config: EmailConfig,
	payload: SendPayload,
	from: string,
	replyTo: string | undefined,
): Promise<ResendResult> {
	const provider = config.provider === "brevo" ? "Brevo" : "Resend";
	try {
		const res =
			config.provider === "brevo"
				? await fetch("https://api.brevo.com/v3/smtp/email", {
						method: "POST",
						headers: {
							"api-key": config.apiKey ?? "",
							"Content-Type": "application/json",
							Accept: "application/json",
						},
						body: JSON.stringify({
							sender: {
								email: extractAddress(from),
								...(extractName(from) && { name: extractName(from) }),
							},
							to: [{ email: payload.to }],
							subject: payload.subject,
							htmlContent: payload.html,
							...(replyTo && { replyTo: { email: replyTo } }),
							...(payload.attachments?.length && {
								attachment: payload.attachments.map((a) => ({
									name: a.filename,
									content: a.content,
								})),
							}),
						}),
					})
				: await fetch("https://api.resend.com/emails", {
						method: "POST",
						headers: {
							Authorization: `Bearer ${config.apiKey}`,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({
							from,
							to: [payload.to],
							subject: payload.subject,
							html: payload.html,
							...(replyTo && { reply_to: replyTo }),
							...(payload.attachments?.length && {
								attachments: payload.attachments,
							}),
						}),
					});

		const body = (await res.json().catch(() => ({}))) as {
			id?: string;
			messageId?: string;
			message?: string;
			name?: string;
			code?: string;
		};

		if (!res.ok) {
			const errMsg =
				body.message ?? body.name ?? body.code ?? `HTTP ${res.status}`;
			console.error(`[emails] ${provider} error: ${errMsg} | to=${payload.to}`);
			return { ok: false, error: `${provider} : ${errMsg}`.slice(0, 512) };
		}

		return { ok: true, messageId: body.id ?? body.messageId };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(
			`[emails] ${provider} fetch exception: ${msg} | to=${payload.to}`,
		);
		return { ok: false, error: msg.slice(0, 512) };
	}
}

// Envoi d'un contenu déjà rendu — aperçus et emails de test.
export const sendRawEmail = internalAction({
	args: { to: v.string(), subject: v.string(), html: v.string() },
	handler: async (ctx, { to, subject, html }): Promise<ResendResult> =>
		await resendSend(ctx, { to, subject, html }),
});

// Email de test, envoyé depuis Intégrations pour valider le fournisseur.
export const sendTestEmail = internalAction({
	args: { to: v.string() },
	handler: async (ctx, { to }): Promise<ResendResult> => {
		return await resendSend(ctx, {
			to,
			subject: `Test d'envoi — ${BRAND_NAME}`,
			html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#1E293B;line-height:1.6">
<p>Bonjour,</p>
<p>Cet email confirme que l'envoi des emails de <strong>${escapeHtml(BRAND_NAME)}</strong> fonctionne avec le fournisseur configuré.</p>
<p>Confirmations, rappels et relances partiront de la même façon.</p>
</div>`,
		});
	},
});

// Données communes aux emails prospects, telles que les attendent les
// templates et le remplacement des variables.
function prospectData(
	booking: {
		prospectFirstName: string;
		prospectLastName: string;
		googleMeetUrl?: string | null;
		cancelToken: string;
		rescheduleToken: string;
	},
	event: { name: string; slug: string },
	host: { name?: string } | null,
): ProspectEmailData {
	return {
		firstName: booking.prospectFirstName,
		lastName: booking.prospectLastName,
		eventName: event.name,
		dateTime: "",
		hostName: host?.name ?? null,
		meetUrl: booking.googleMeetUrl,
		cancelUrl: `${SITE_URL}/book/manage/${booking.cancelToken}`,
		rescheduleUrl: `${SITE_URL}/book/reschedule/${booking.rescheduleToken}`,
		bookingUrl: `${SITE_URL}/book/${event.slug}`,
	};
}

// ============================================================
// Pièce jointe .ics
// ============================================================

// Construit la pièce jointe calendrier d'un rendez-vous. Encodée en base64,
// comme l'attend l'API Resend.
function icsAttachment(
	booking: {
		_id: string;
		startTime: number;
		endTime: number;
		googleMeetUrl?: string | null;
	},
	eventName: string,
	hostName: string | null,
): { filename: string; content: string } {
	const meetLine = booking.googleMeetUrl
		? `Lien de réunion : ${booking.googleMeetUrl}`
		: "Le lien de réunion vous sera transmis avant le rendez-vous.";

	const ics = buildIcs({
		// UID stable : réimporter le fichier met à jour l'entrée au lieu d'en
		// créer une seconde.
		uid: `${booking._id}@${BRAND_NAME.toLowerCase().replace(/\s+/g, "-")}`,
		startMs: booking.startTime,
		endMs: booking.endTime,
		title: hostName ? `${eventName} — ${hostName}` : eventName,
		description: meetLine,
		location: booking.googleMeetUrl ?? undefined,
		organizerName: BRAND_NAME,
	});

	return {
		filename: "rendez-vous.ics",
		content: Buffer.from(ics, "utf8").toString("base64"),
	};
}

// ============================================================
// Log helper
// ============================================================

type LogType =
	| "email_confirmation"
	| "email_reminder"
	| "email_host_notif"
	| "email_cancellation"
	| "email_reschedule"
	| "email_invitation"
	| "email_abandoned_lead"
	| "email_sequence"
	| "email_google_failed";

async function logEmail(
	ctx: ActionCtx,
	args: {
		type: LogType;
		bookingId?: string;
		leadId?: string;
		recipient: string;
		result: ResendResult;
	},
): Promise<void> {
	try {
		await ctx.runMutation(internal.emailsInternal.insertLogRow, {
			type: args.type,
			bookingId: args.bookingId,
			leadId: args.leadId,
			recipient: args.recipient,
			status: args.result.ok ? "sent" : "failed",
			error: args.result.error,
		});
	} catch (e) {
		console.error("[emails] logEmail mutation failed:", e);
	}
}

// ============================================================
// sendBookingConfirmation — to prospect
// ============================================================

export const sendBookingConfirmation = internalAction({
	args: { bookingId: v.id("bookings") },
	handler: async (ctx, { bookingId }) => {
		const booking = await ctx.runQuery(
			internal.emailsInternal.getBookingForEmail,
			{ bookingId },
		);
		if (!booking) {
			console.warn(
				`[emails] sendBookingConfirmation: booking ${bookingId} not found`,
			);
			return;
		}
		if (!booking.prospectEmail) return;

		// Cet email part TOUJOURS, même quand un événement Google existe. Il a
		// longtemps été supprimé dans ce cas, en supposant que l'invitation Google
		// suffisait — mais elle part au nom du compte Google connecté, jamais au
		// nom du business. Le prospect ne voyait donc jamais la marque, et Gmail
		// étiquetait l'expéditeur comme inconnu. Google ne notifie plus le
		// prospect (sendUpdates=none) : c'est ce message qui le prévient.

		const event = await ctx.runQuery(internal.emailsInternal.getEventForEmail, {
			eventId: booking.eventId,
		});
		if (!event) return;

		const host = await ctx.runQuery(internal.emailsInternal.getUserForEmail, {
			userId: booking.hostId,
		});

		const dateStr = formatDateFR(booking.startTime, booking.timezone);

		const calLink = {
			startMs: booking.startTime,
			endMs: booking.endTime,
			title: host?.name ? `${event.name} — ${host.name}` : event.name,
			details: booking.googleMeetUrl
				? `Lien de réunion : ${booking.googleMeetUrl}`
				: undefined,
			location: booking.googleMeetUrl ?? undefined,
		};

		const template = await ctx.runQuery(
			internal.emailCustomization.resolveTemplateInternal,
			{ kind: "confirmation", eventId: event._id },
		);
		const brand = await ctx.runQuery(
			internal.emailBranding.getBrandInternal,
			{},
		);
		const { subject, html } = renderProspectEmail(
			"confirmation",
			{
				...prospectData(booking, event, host),
				dateTime: dateStr,
				googleCalUrl: googleCalendarUrl(calLink),
				outlookCalUrl: outlookCalendarUrl(calLink),
			},
			template,
			brand,
		);

		const result = await resendSend(ctx, {
			to: booking.prospectEmail,
			subject,
			html,
			attachments: [icsAttachment(booking, event.name, host?.name ?? null)],
			senderUser: host,
		});

		await logEmail(ctx, {
			type: "email_confirmation",
			bookingId,
			leadId: booking.leadId,
			recipient: booking.prospectEmail,
			result,
		});
	},
});

// ============================================================
// sendHostNotification — to closer / host
// ============================================================

// Agenda Google injoignable : le rendez-vous existe, mais sans événement ni
// lien de visio. Sans cette alerte, personne ne l'apprend avant que le
// prospect ne se plaigne de n'avoir reçu aucun lien.
export const sendGoogleSyncAlert = internalAction({
	args: { bookingId: v.id("bookings"), reason: v.string() },
	handler: async (ctx, { bookingId, reason }) => {
		const booking = await ctx.runQuery(
			internal.emailsInternal.getBookingForEmail,
			{ bookingId },
		);
		if (!booking) return;

		const event = await ctx.runQuery(internal.emailsInternal.getEventForEmail, {
			eventId: booking.eventId,
		});
		const host = await ctx.runQuery(internal.emailsInternal.getUserForEmail, {
			userId: booking.hostId,
		});
		if (!host?.email) return;

		const dateStr = formatDateFR(booking.startTime, booking.timezone);
		// Le message de Google est technique : on le traduit quand on le
		// reconnaît, et on le joint tel quel pour le diagnostic.
		const explanation = /requiredAccessLevel|writer access/i.test(reason)
			? "Le compte Google connecté n'a pas le droit d'écrire dans l'agenda choisi. Dans Paramètres → Calendrier Google, choisis un agenda dont ce compte est propriétaire, ou demande le droit « Apporter des modifications aux événements »."
			: /invalid_grant|unauthorized|401/i.test(reason)
				? "La connexion Google a expiré. Reconnecte le compte dans Paramètres → Calendrier Google."
				: "Google a refusé la création de l'événement.";

		const brand = await ctx.runQuery(
			internal.emailBranding.getBrandInternal,
			{},
		);
		const html = withBrand(brand, () =>
			googleSyncAlertTemplate({
				hostName: host.name ?? null,
				prospectName: booking.prospectName,
				eventName: event?.name ?? booking.eventSlug,
				dateTime: dateStr,
				explanation,
				reason: reason.slice(0, 400),
				settingsUrl: `${SITE_URL}/settings/calendar`,
			}),
		);

		const result = await resendSend(ctx, {
			to: host.email,
			subject: `⚠ RDV sans agenda ni visio — ${booking.prospectName}`,
			html,
		});

		await logEmail(ctx, {
			type: "email_google_failed",
			bookingId,
			leadId: booking.leadId,
			recipient: host.email,
			result,
		});
	},
});

export const sendHostNotification = internalAction({
	args: { bookingId: v.id("bookings") },
	handler: async (ctx, { bookingId }) => {
		const booking = await ctx.runQuery(
			internal.emailsInternal.getBookingForEmail,
			{ bookingId },
		);
		if (!booking) return;

		const event = await ctx.runQuery(internal.emailsInternal.getEventForEmail, {
			eventId: booking.eventId,
		});
		if (!event) return;

		const host = await ctx.runQuery(internal.emailsInternal.getUserForEmail, {
			userId: booking.hostId,
		});
		if (!host?.email) {
			console.log(
				`[emails] sendHostNotification: host has no email, booking=${bookingId}`,
			);
			return;
		}

		let customAnswers: Record<string, string> | undefined;
		const bookingAny = booking as typeof booking & { formAnswers?: string };
		if (bookingAny.formAnswers) {
			try {
				const parsed = JSON.parse(bookingAny.formAnswers) as unknown;
				if (
					parsed !== null &&
					typeof parsed === "object" &&
					!Array.isArray(parsed)
				) {
					customAnswers = Object.fromEntries(
						Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [
							k,
							typeof v === "string" ? v : String(v),
						]),
					);
				}
			} catch {
				// formAnswers is best-effort — ignore parse failures
			}
		}

		const dateStr = formatDateFR(booking.startTime, booking.timezone);

		const brand = await ctx.runQuery(
			internal.emailBranding.getBrandInternal,
			{},
		);
		const html = withBrand(brand, () =>
			hostNotificationTemplate({
				hostName: host.name ?? null,
				prospectName: booking.prospectName,
				eventName: event.name,
				dateTime: dateStr,
				meetUrl: booking.googleMeetUrl,
				prospectEmail: booking.prospectEmail,
				prospectPhone: booking.prospectPhone,
				customAnswers,
				dashboardUrl: `${SITE_URL}/crm`,
			}),
		);

		const result = await resendSend(ctx, {
			to: host.email,
			subject: `Nouveau RDV — ${booking.prospectName} (${event.name})`,
			html,
		});

		await logEmail(ctx, {
			type: "email_host_notif",
			bookingId,
			leadId: booking.leadId,
			recipient: host.email,
			result,
		});
	},
});

// ============================================================
// sendReminder — H-2 to prospect
// ============================================================

export const sendReminder = internalAction({
	args: { bookingId: v.id("bookings") },
	handler: async (ctx, { bookingId }) => {
		const booking = await ctx.runQuery(
			internal.emailsInternal.getBookingForEmail,
			{ bookingId },
		);
		if (!booking) return;

		// Double-check idempotence — guard against two overlapping cron ticks
		if (
			booking.reminderSentAt !== undefined &&
			booking.reminderSentAt !== null
		) {
			console.log(`[emails] sendReminder: already sent, booking=${bookingId}`);
			return;
		}

		if (!booking.prospectEmail) return;
		if (booking.status !== "confirmed" && booking.status !== "rescheduled")
			return;

		const event = await ctx.runQuery(internal.emailsInternal.getEventForEmail, {
			eventId: booking.eventId,
		});
		if (!event) return;

		const host = await ctx.runQuery(internal.emailsInternal.getUserForEmail, {
			userId: booking.hostId,
		});

		const dateStr = formatDateFR(booking.startTime, booking.timezone);

		const template = await ctx.runQuery(
			internal.emailCustomization.resolveTemplateInternal,
			{ kind: "reminder", eventId: event._id },
		);
		const brand = await ctx.runQuery(
			internal.emailBranding.getBrandInternal,
			{},
		);
		const { subject, html } = renderProspectEmail(
			"reminder",
			{ ...prospectData(booking, event, host), dateTime: dateStr },
			template,
			brand,
		);

		const result = await resendSend(ctx, {
			to: booking.prospectEmail,
			subject,
			html,
			senderUser: host,
		});

		await logEmail(ctx, {
			type: "email_reminder",
			bookingId,
			leadId: booking.leadId,
			recipient: booking.prospectEmail,
			result,
		});
	},
});

// ============================================================
// sendCancellation — to prospect
// ============================================================

export const sendCancellation = internalAction({
	args: { bookingId: v.id("bookings") },
	handler: async (ctx, { bookingId }) => {
		const booking = await ctx.runQuery(
			internal.emailsInternal.getBookingForEmail,
			{ bookingId },
		);
		if (!booking) return;
		if (!booking.prospectEmail) return;

		const event = await ctx.runQuery(internal.emailsInternal.getEventForEmail, {
			eventId: booking.eventId,
		});
		if (!event) return;

		const host = await ctx.runQuery(internal.emailsInternal.getUserForEmail, {
			userId: booking.hostId,
		});

		const dateStr = formatDateFR(booking.startTime, booking.timezone);
		const rescheduleUrl = event.allowReschedule
			? `${SITE_URL}/book/reschedule/${booking.rescheduleToken}`
			: undefined;

		const template = await ctx.runQuery(
			internal.emailCustomization.resolveTemplateInternal,
			{ kind: "cancellation", eventId: event._id },
		);
		const brand = await ctx.runQuery(
			internal.emailBranding.getBrandInternal,
			{},
		);
		const { subject, html } = renderProspectEmail(
			"cancellation",
			{
				...prospectData(booking, event, host),
				dateTime: dateStr,
				rescheduleUrl: rescheduleUrl ?? null,
				reason: booking.cancelReason,
			},
			template,
			brand,
		);

		const result = await resendSend(ctx, {
			to: booking.prospectEmail,
			subject,
			html,
			senderUser: host,
		});

		await logEmail(ctx, {
			type: "email_cancellation",
			bookingId,
			leadId: booking.leadId,
			recipient: booking.prospectEmail,
			result,
		});
	},
});

// ============================================================
// sendReschedule — to prospect
// ============================================================

export const sendReschedule = internalAction({
	args: {
		bookingId: v.id("bookings"),
		previousStartTime: v.number(),
		previousTimezone: v.string(),
	},
	handler: async (ctx, { bookingId, previousStartTime, previousTimezone }) => {
		const booking = await ctx.runQuery(
			internal.emailsInternal.getBookingForEmail,
			{ bookingId },
		);
		if (!booking) return;
		if (!booking.prospectEmail) return;

		const event = await ctx.runQuery(internal.emailsInternal.getEventForEmail, {
			eventId: booking.eventId,
		});
		if (!event) return;

		const host = await ctx.runQuery(internal.emailsInternal.getUserForEmail, {
			userId: booking.hostId,
		});

		const oldDateStr = formatDateFR(previousStartTime, previousTimezone);
		const newDateStr = formatDateFR(booking.startTime, booking.timezone);

		const template = await ctx.runQuery(
			internal.emailCustomization.resolveTemplateInternal,
			{ kind: "reschedule", eventId: event._id },
		);
		const brand = await ctx.runQuery(
			internal.emailBranding.getBrandInternal,
			{},
		);
		const { subject, html } = renderProspectEmail(
			"reschedule",
			{
				...prospectData(booking, event, host),
				dateTime: newDateStr,
				oldDateTime: oldDateStr,
			},
			template,
			brand,
		);

		const result = await resendSend(ctx, {
			to: booking.prospectEmail,
			subject,
			html,
			// Même UID que la confirmation : l'agenda du prospect déplace l'entrée
			// existante au lieu d'en créer une seconde.
			attachments: [icsAttachment(booking, event.name, host?.name ?? null)],
			senderUser: host,
		});

		await logEmail(ctx, {
			type: "email_reschedule",
			bookingId,
			leadId: booking.leadId,
			recipient: booking.prospectEmail,
			result,
		});
	},
});

// ============================================================
// sendInvitation — nouveau membre de l'équipe
// ============================================================

// Libellés des rôles, alignés sur la page Équipe. Le descriptif est repris
// tel quel dans l'email : la personne invitée doit comprendre ce qu'elle
// pourra faire avant même de créer son compte.
const ROLE_COPY: Record<string, { label: string; description: string }> = {
	closer: {
		label: "Closer",
		description:
			"Mène les rendez-vous et suit les leads qui lui sont assignés.",
	},
	setter: {
		label: "Setter",
		description: "Qualifie les prospects et prend les rendez-vous.",
	},
	coach: {
		label: "Coach",
		description: "Accompagne l'équipe sur les leads qui lui sont assignés.",
	},
	head_of_sales: {
		label: "Head of Sales",
		description: "Pilote l'équipe commerciale, accès complet.",
	},
	ceo: { label: "CEO", description: "Accès complet à l'espace de travail." },
	ops: {
		label: "Ops",
		description: "Administre la configuration et les intégrations.",
	},
	admin: {
		label: "Admin",
		description: "Accès complet, y compris la gestion des membres.",
	},
	viewer: {
		label: "Observateur",
		description:
			"Consulte les rendez-vous, les leads et le chiffre d'affaires. Ne peut rien modifier.",
	},
	integrations: {
		label: "Intégrations",
		description:
			"Branche les outils externes : Make, Zapier, webhooks, systeme.io. Ne voit ni les leads, ni les appels, ni les chiffres.",
	},
};

export const sendInvitation = internalAction({
	args: {
		to: v.string(),
		role: v.string(),
		inviterName: v.union(v.string(), v.null()),
		eventNames: v.optional(v.array(v.string())),
	},
	handler: async (ctx, { to, role, inviterName, eventNames }) => {
		const copy = ROLE_COPY[role] ?? {
			label: role,
			description: "Accès à l'espace de travail.",
		};
		const expiresAt = Date.now() + 14 * 24 * 60 * 60 * 1000;

		const result = await resendSend(ctx, {
			to,
			subject: `Invitation à rejoindre ${BRAND_NAME}`,
			html: withBrand(
				await ctx.runQuery(internal.emailBranding.getBrandInternal, {}),
				() =>
					invitationTemplate({
						inviterName,
						roleLabel: copy.label,
						roleDescription: copy.description,
						eventNames: eventNames ?? [],
						signupUrl: `${SITE_URL}/signup`,
						expiresLabel: formatDateFR(expiresAt, "Europe/Paris"),
					}),
			),
		});

		await logEmail(ctx, {
			type: "email_invitation",
			recipient: to,
			result,
		});
	},
});

// ============================================================
// sendAbandonedLead — alerte interne "formulaire abandonné"
// ============================================================
// Destinée à l'équipe, pas au prospect : le relancer par email alors qu'il n'a
// jamais validé son inscription serait déplacé.

export const sendAbandonedLead = internalAction({
	args: { partialLeadId: v.id("partialLeads") },
	handler: async (ctx, { partialLeadId }) => {
		const ctxData = await ctx.runQuery(
			internal.emailsInternal.getAbandonedLeadContext,
			{ partialLeadId },
		);
		if (!ctxData) return;
		if (ctxData.recipients.length === 0) {
			console.log("[emails] sendAbandonedLead: aucun destinataire admin");
			return;
		}

		const prospectName =
			`${ctxData.firstName ?? ""} ${ctxData.lastName ?? ""}`.trim() ||
			ctxData.phone ||
			"Prospect sans nom";

		const brand = await ctx.runQuery(
			internal.emailBranding.getBrandInternal,
			{},
		);
		const html = withBrand(brand, () =>
			abandonedLeadTemplate({
				prospectName,
				prospectPhone: ctxData.phone,
				prospectEmail: ctxData.email,
				eventName: ctxData.eventName,
				capturedAtLabel: formatDateFR(ctxData.firstSeenAt, "Europe/Paris"),
				crmUrl: `${SITE_URL}/crm`,
			}),
		);

		// Un envoi par destinataire : Resend mettrait sinon les adresses de
		// l'équipe en clair dans le même en-tête To.
		for (const to of ctxData.recipients) {
			const result = await resendSend(ctx, {
				to,
				subject: `Formulaire abandonné — ${prospectName}`,
				html,
			});
			await logEmail(ctx, {
				type: "email_abandoned_lead",
				recipient: to,
				result,
			});
		}
	},
});

// ============================================================
// sendSequenceStep — nurturing
// ============================================================

export const sendSequenceStep = internalAction({
	args: {
		leadId: v.id("leads"),
		bookingId: v.optional(v.id("bookings")),
		subject: v.string(),
		body: v.string(),
	},
	handler: async (ctx, { leadId, bookingId, subject, body }) => {
		const lead = await ctx.runQuery(
			internal.sequences.getLeadForSequenceInternal,
			{ leadId, bookingId },
		);
		// Double garde : le lead a pu se désabonner entre la planification de
		// l'étape et son envoi.
		if (!lead?.email || lead.optedOut) return;

		const token = await ctx.runMutation(
			internal.sequences.getOrCreateUnsubTokenInternal,
			{ leadId },
		);
		if (!token) return;

		// Mêmes variables que les emails de rendez-vous. Celles qui n'ont pas de
		// valeur (pas de rendez-vous rattaché, par exemple) disparaissent du texte.
		const values = {
			prenom: lead.firstName,
			nom: lead.lastName,
			evenement: lead.eventName,
			date:
				lead.startTime && lead.timezone
					? formatDateFR(lead.startTime, lead.timezone)
					: null,
			closer: lead.closerName,
			lien_meet: lead.meetUrl,
			lien_reservation: lead.eventSlug
				? `${SITE_URL}/book/${lead.eventSlug}`
				: null,
			lien_replanification: lead.rescheduleToken
				? `${SITE_URL}/book/reschedule/${lead.rescheduleToken}`
				: null,
			lien_annulation: lead.cancelToken
				? `${SITE_URL}/book/manage/${lead.cancelToken}`
				: null,
			entreprise: BRAND_NAME,
		};
		const fill = (s: string) => fillVariables(s, values).trim();

		const closer = lead.closerUserId
			? await ctx.runQuery(internal.emailsInternal.getUserForEmail, {
					userId: lead.closerUserId,
				})
			: null;

		const result = await resendSend(ctx, {
			to: lead.email,
			subject: fill(subject),
			html: withBrand(
				await ctx.runQuery(internal.emailBranding.getBrandInternal, {}),
				() =>
					sequenceStepTemplate({
						bodyText: fill(body),
						unsubscribeUrl: `${SITE_URL}/unsubscribe/${token}`,
					}),
			),
			senderUser: closer,
		});

		await logEmail(ctx, {
			type: "email_sequence",
			leadId,
			recipient: lead.email,
			result,
		});
	},
});
