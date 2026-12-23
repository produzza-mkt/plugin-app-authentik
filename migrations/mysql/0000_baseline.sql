CREATE TABLE `authentik_accounts` (
	`user_id` varchar(191) NOT NULL,
	`issuer` longtext NOT NULL,
	`subject` longtext NOT NULL,
	`missing_since` bigint,
	`held_at` bigint,
	`suspended_at` bigint,
	CONSTRAINT `authentik_accounts_user_id` PRIMARY KEY(`user_id`)
);
--> statement-breakpoint
ALTER TABLE `authentik_accounts` ADD CONSTRAINT `authentik_accounts_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
