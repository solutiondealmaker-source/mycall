import type { MetadataRoute } from "next";

// Aucune page de Mycall n'a vocation à être indexée.
//
// Le CRM et les réglages contiennent des données de prospects. Les pages de
// réservation, elles, se partagent par lien direct, par email ou par publicité :
// personne ne les cherche sur un moteur de recherche.
//
// Sans ce fichier, les robots d'indexation — ceux des moteurs comme ceux des
// IA, bien plus voraces — parcourent ces pages en continu. Chaque visite
// déclenche une exécution serveur facturée et une requête en base, pour aucun
// client. C'est une cause classique de facture inexpliquée.
//
// Si un client veut un jour que sa page soit trouvée sur Google, il suffit
// d'autoriser son adresse précise plutôt que d'ouvrir l'ensemble.
export default function robots(): MetadataRoute.Robots {
	return {
		rules: [{ userAgent: "*", disallow: "/" }],
	};
}
