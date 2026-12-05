export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.4"
  }
  public: {
    Tables: {
      acc_journal_lines: {
        Row: {
          account: string
          account_name: string | null
          converted_amount_sek: number | null
          created_at: string
          credit: number
          debit: number
          description: string | null
          exchange_rate: number | null
          exchange_rate_date: string | null
          exchange_rate_overridden: boolean
          exchange_rate_source: string | null
          id: string
          original_amount: number | null
          original_currency: string | null
          sort_order: number
          verification_id: string
        }
        Insert: {
          account: string
          account_name?: string | null
          converted_amount_sek?: number | null
          created_at?: string
          credit?: number
          debit?: number
          description?: string | null
          exchange_rate?: number | null
          exchange_rate_date?: string | null
          exchange_rate_overridden?: boolean
          exchange_rate_source?: string | null
          id?: string
          original_amount?: number | null
          original_currency?: string | null
          sort_order?: number
          verification_id: string
        }
        Update: {
          account?: string
          account_name?: string | null
          converted_amount_sek?: number | null
          created_at?: string
          credit?: number
          debit?: number
          description?: string | null
          exchange_rate?: number | null
          exchange_rate_date?: string | null
          exchange_rate_overridden?: boolean
          exchange_rate_source?: string | null
          id?: string
          original_amount?: number | null
          original_currency?: string | null
          sort_order?: number
          verification_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "acc_journal_lines_verification_id_fkey"
            columns: ["verification_id"]
            isOneToOne: false
            referencedRelation: "acc_verifications"
            referencedColumns: ["id"]
          },
        ]
      }
      acc_periods: {
        Row: {
          created_at: string
          id: string
          locked_at: string | null
          locked_by: string | null
          month: number
          status: string
          updated_at: string
          year: number
        }
        Insert: {
          created_at?: string
          id?: string
          locked_at?: string | null
          locked_by?: string | null
          month: number
          status?: string
          updated_at?: string
          year: number
        }
        Update: {
          created_at?: string
          id?: string
          locked_at?: string | null
          locked_by?: string | null
          month?: number
          status?: string
          updated_at?: string
          year?: number
        }
        Relationships: []
      }
      acc_purchase_lines: {
        Row: {
          created_at: string
          description: string
          expense_account: string
          gross_amount: number
          id: string
          net_amount: number
          notes: string | null
          purchase_id: string
          sort_order: number
          vat_amount: number
          vat_rate: number
          vat_treatment: string
        }
        Insert: {
          created_at?: string
          description?: string
          expense_account?: string
          gross_amount?: number
          id?: string
          net_amount?: number
          notes?: string | null
          purchase_id: string
          sort_order?: number
          vat_amount?: number
          vat_rate?: number
          vat_treatment?: string
        }
        Update: {
          created_at?: string
          description?: string
          expense_account?: string
          gross_amount?: number
          id?: string
          net_amount?: number
          notes?: string | null
          purchase_id?: string
          sort_order?: number
          vat_amount?: number
          vat_rate?: number
          vat_treatment?: string
        }
        Relationships: [
          {
            foreignKeyName: "acc_purchase_lines_purchase_id_fkey"
            columns: ["purchase_id"]
            isOneToOne: false
            referencedRelation: "acc_purchases"
            referencedColumns: ["id"]
          },
        ]
      }
      acc_purchases: {
        Row: {
          converted_gross_amount_sek: number | null
          converted_net_amount_sek: number | null
          converted_vat_amount_sek: number | null
          created_at: string
          created_by: string | null
          currency: string
          description: string | null
          document_date: string
          document_file_path: string | null
          document_quality_status: string
          document_type: string
          due_date: string | null
          ecb_exchange_rate: number | null
          ecb_exchange_rate_date: string | null
          exchange_rate: number | null
          exchange_rate_date: string | null
          exchange_rate_overridden: boolean
          exchange_rate_override_reason: string | null
          exchange_rate_source: string
          gross_amount: number
          id: string
          net_amount: number
          notes: string | null
          original_currency: string | null
          original_gross_amount: number | null
          original_net_amount: number | null
          original_vat_amount: number | null
          payment_source: string
          posting_date: string | null
          status: string
          supplier_id: string | null
          supplier_invoice_number: string | null
          updated_at: string
          vat_amount: number
          vat_evidence_status: string
          verification_id: string | null
        }
        Insert: {
          converted_gross_amount_sek?: number | null
          converted_net_amount_sek?: number | null
          converted_vat_amount_sek?: number | null
          created_at?: string
          created_by?: string | null
          currency?: string
          description?: string | null
          document_date: string
          document_file_path?: string | null
          document_quality_status?: string
          document_type?: string
          due_date?: string | null
          ecb_exchange_rate?: number | null
          ecb_exchange_rate_date?: string | null
          exchange_rate?: number | null
          exchange_rate_date?: string | null
          exchange_rate_overridden?: boolean
          exchange_rate_override_reason?: string | null
          exchange_rate_source?: string
          gross_amount?: number
          id?: string
          net_amount?: number
          notes?: string | null
          original_currency?: string | null
          original_gross_amount?: number | null
          original_net_amount?: number | null
          original_vat_amount?: number | null
          payment_source?: string
          posting_date?: string | null
          status?: string
          supplier_id?: string | null
          supplier_invoice_number?: string | null
          updated_at?: string
          vat_amount?: number
          vat_evidence_status?: string
          verification_id?: string | null
        }
        Update: {
          converted_gross_amount_sek?: number | null
          converted_net_amount_sek?: number | null
          converted_vat_amount_sek?: number | null
          created_at?: string
          created_by?: string | null
          currency?: string
          description?: string | null
          document_date?: string
          document_file_path?: string | null
          document_quality_status?: string
          document_type?: string
          due_date?: string | null
          ecb_exchange_rate?: number | null
          ecb_exchange_rate_date?: string | null
          exchange_rate?: number | null
          exchange_rate_date?: string | null
          exchange_rate_overridden?: boolean
          exchange_rate_override_reason?: string | null
          exchange_rate_source?: string
          gross_amount?: number
          id?: string
          net_amount?: number
          notes?: string | null
          original_currency?: string | null
          original_gross_amount?: number | null
          original_net_amount?: number | null
          original_vat_amount?: number | null
          payment_source?: string
          posting_date?: string | null
          status?: string
          supplier_id?: string | null
          supplier_invoice_number?: string | null
          updated_at?: string
          vat_amount?: number
          vat_evidence_status?: string
          verification_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "acc_purchases_supplier_id_fkey"
            columns: ["supplier_id"]
            isOneToOne: false
            referencedRelation: "acc_suppliers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "acc_purchases_verification_id_fkey"
            columns: ["verification_id"]
            isOneToOne: false
            referencedRelation: "acc_verifications"
            referencedColumns: ["id"]
          },
        ]
      }
      acc_sales_invoice_links: {
        Row: {
          created_at: string
          id: string
          invoice_id: string
          posted_at: string
          posted_by: string | null
          posting_reason: string
          source_snapshot_json: Json
          verification_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          invoice_id: string
          posted_at?: string
          posted_by?: string | null
          posting_reason?: string
          source_snapshot_json: Json
          verification_id: string
        }
        Update: {
          created_at?: string
          id?: string
          invoice_id?: string
          posted_at?: string
          posted_by?: string | null
          posting_reason?: string
          source_snapshot_json?: Json
          verification_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "acc_sales_invoice_links_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: true
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "acc_sales_invoice_links_verification_id_fkey"
            columns: ["verification_id"]
            isOneToOne: true
            referencedRelation: "acc_verifications"
            referencedColumns: ["id"]
          },
        ]
      }
      acc_suppliers: {
        Row: {
          country: string
          created_at: string
          id: string
          name: string
          notes: string | null
          org_number: string | null
          supplier_type: string
          updated_at: string
          vat_number: string | null
        }
        Insert: {
          country?: string
          created_at?: string
          id?: string
          name: string
          notes?: string | null
          org_number?: string | null
          supplier_type?: string
          updated_at?: string
          vat_number?: string | null
        }
        Update: {
          country?: string
          created_at?: string
          id?: string
          name?: string
          notes?: string | null
          org_number?: string | null
          supplier_type?: string
          updated_at?: string
          vat_number?: string | null
        }
        Relationships: []
      }
      acc_vat_periods: {
        Row: {
          created_at: string
          deadline: string | null
          filing_confirmation_path: string | null
          filing_confirmed_at: string | null
          id: string
          notes: string | null
          quarter: number
          snapshot_created_at: string | null
          snapshot_created_by: string | null
          snapshot_data: Json | null
          snapshot_hash: string | null
          status: string
          updated_at: string
          workflow_state: Json
          year: number
        }
        Insert: {
          created_at?: string
          deadline?: string | null
          filing_confirmation_path?: string | null
          filing_confirmed_at?: string | null
          id?: string
          notes?: string | null
          quarter: number
          snapshot_created_at?: string | null
          snapshot_created_by?: string | null
          snapshot_data?: Json | null
          snapshot_hash?: string | null
          status?: string
          updated_at?: string
          workflow_state?: Json
          year: number
        }
        Update: {
          created_at?: string
          deadline?: string | null
          filing_confirmation_path?: string | null
          filing_confirmed_at?: string | null
          id?: string
          notes?: string | null
          quarter?: number
          snapshot_created_at?: string | null
          snapshot_created_by?: string | null
          snapshot_data?: Json | null
          snapshot_hash?: string | null
          status?: string
          updated_at?: string
          workflow_state?: Json
          year?: number
        }
        Relationships: []
      }
      acc_verifications: {
        Row: {
          created_at: string
          created_by: string | null
          description: string
          id: string
          is_posted: boolean
          period_id: string | null
          posted_at: string | null
          posted_by: string | null
          source_id: string | null
          source_type: string
          verification_date: string
          verification_number: string | null
        }
        Insert: {
          created_at?: string
          created_by?: string | null
          description?: string
          id?: string
          is_posted?: boolean
          period_id?: string | null
          posted_at?: string | null
          posted_by?: string | null
          source_id?: string | null
          source_type?: string
          verification_date: string
          verification_number?: string | null
        }
        Update: {
          created_at?: string
          created_by?: string | null
          description?: string
          id?: string
          is_posted?: boolean
          period_id?: string | null
          posted_at?: string | null
          posted_by?: string | null
          source_id?: string | null
          source_type?: string
          verification_date?: string
          verification_number?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "acc_verifications_period_id_fkey"
            columns: ["period_id"]
            isOneToOne: false
            referencedRelation: "acc_periods"
            referencedColumns: ["id"]
          },
        ]
      }
      billing_events: {
        Row: {
          created_at: string
          created_by: string | null
          event_type: string
          id: string
          metadata: Json | null
          quote_id: string | null
          stripe_invoice_id: string | null
          stripe_quote_id: string | null
        }
        Insert: {
          created_at?: string
          created_by?: string | null
          event_type: string
          id?: string
          metadata?: Json | null
          quote_id?: string | null
          stripe_invoice_id?: string | null
          stripe_quote_id?: string | null
        }
        Update: {
          created_at?: string
          created_by?: string | null
          event_type?: string
          id?: string
          metadata?: Json | null
          quote_id?: string | null
          stripe_invoice_id?: string | null
          stripe_quote_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "billing_events_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quote_computed_totals"
            referencedColumns: ["quote_id"]
          },
          {
            foreignKeyName: "billing_events_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quotes"
            referencedColumns: ["id"]
          },
        ]
      }
      bom_events: {
        Row: {
          actor_email: string | null
          actor_type: string | null
          bom_id: string
          created_at: string
          event_type: string
          id: string
          metadata: Json | null
        }
        Insert: {
          actor_email?: string | null
          actor_type?: string | null
          bom_id: string
          created_at?: string
          event_type: string
          id?: string
          metadata?: Json | null
        }
        Update: {
          actor_email?: string | null
          actor_type?: string | null
          bom_id?: string
          created_at?: string
          event_type?: string
          id?: string
          metadata?: Json | null
        }
        Relationships: [
          {
            foreignKeyName: "bom_events_bom_id_fkey"
            columns: ["bom_id"]
            isOneToOne: false
            referencedRelation: "boms"
            referencedColumns: ["id"]
          },
        ]
      }
      bom_items: {
        Row: {
          bom_id: string
          cost_ex_vat_at_time: number | null
          created_at: string
          id: string
          quantity: number
          sku_id: string
        }
        Insert: {
          bom_id: string
          cost_ex_vat_at_time?: number | null
          created_at?: string
          id?: string
          quantity?: number
          sku_id: string
        }
        Update: {
          bom_id?: string
          cost_ex_vat_at_time?: number | null
          created_at?: string
          id?: string
          quantity?: number
          sku_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bom_items_bom_id_fkey"
            columns: ["bom_id"]
            isOneToOne: false
            referencedRelation: "boms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "bom_items_sku_id_fkey"
            columns: ["sku_id"]
            isOneToOne: false
            referencedRelation: "skus"
            referencedColumns: ["id"]
          },
        ]
      }
      boms: {
        Row: {
          bom_group_id: string
          created_at: string
          created_by: string | null
          customer_id: string | null
          id: string
          project_name: string
          revision_created_at: string | null
          revision_created_by: string | null
          revision_reason_note: string | null
          revision_reason_type: string | null
          updated_at: string
          version: number
        }
        Insert: {
          bom_group_id?: string
          created_at?: string
          created_by?: string | null
          customer_id?: string | null
          id?: string
          project_name: string
          revision_created_at?: string | null
          revision_created_by?: string | null
          revision_reason_note?: string | null
          revision_reason_type?: string | null
          updated_at?: string
          version?: number
        }
        Update: {
          bom_group_id?: string
          created_at?: string
          created_by?: string | null
          customer_id?: string | null
          id?: string
          project_name?: string
          revision_created_at?: string | null
          revision_created_by?: string | null
          revision_reason_note?: string | null
          revision_reason_type?: string | null
          updated_at?: string
          version?: number
        }
        Relationships: [
          {
            foreignKeyName: "boms_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "boms_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      business_settings: {
        Row: {
          address_city: string | null
          address_country: string
          address_postcode: string | null
          address_street: string | null
          bank_name: string | null
          bankgiro_number: string | null
          bic: string | null
          contact_email: string | null
          contact_phone: string | null
          f_skatt_approved: boolean
          iban: string | null
          id: number
          legal_name: string
          org_number: string | null
          payee_name: string | null
          payment_terms_days: number
          support_email: string | null
          updated_at: string
          vat_number: string | null
          website: string | null
        }
        Insert: {
          address_city?: string | null
          address_country?: string
          address_postcode?: string | null
          address_street?: string | null
          bank_name?: string | null
          bankgiro_number?: string | null
          bic?: string | null
          contact_email?: string | null
          contact_phone?: string | null
          f_skatt_approved?: boolean
          iban?: string | null
          id?: number
          legal_name?: string
          org_number?: string | null
          payee_name?: string | null
          payment_terms_days?: number
          support_email?: string | null
          updated_at?: string
          vat_number?: string | null
          website?: string | null
        }
        Update: {
          address_city?: string | null
          address_country?: string
          address_postcode?: string | null
          address_street?: string | null
          bank_name?: string | null
          bankgiro_number?: string | null
          bic?: string | null
          contact_email?: string | null
          contact_phone?: string | null
          f_skatt_approved?: boolean
          iban?: string | null
          id?: number
          legal_name?: string
          org_number?: string | null
          payee_name?: string | null
          payment_terms_days?: number
          support_email?: string | null
          updated_at?: string
          vat_number?: string | null
          website?: string | null
        }
        Relationships: []
      }
      contact_intake_events: {
        Row: {
          created_at: string
          email: string
          email_normalized: string
          error: Json | null
          id: string
          matched_entity_id: string | null
          matched_entity_type: string | null
          name: string
          payload: Json
          phone: string | null
          result: string
          source: string
        }
        Insert: {
          created_at?: string
          email: string
          email_normalized: string
          error?: Json | null
          id?: string
          matched_entity_id?: string | null
          matched_entity_type?: string | null
          name: string
          payload?: Json
          phone?: string | null
          result: string
          source?: string
        }
        Update: {
          created_at?: string
          email?: string
          email_normalized?: string
          error?: Json | null
          id?: string
          matched_entity_id?: string | null
          matched_entity_type?: string | null
          name?: string
          payload?: Json
          phone?: string | null
          result?: string
          source?: string
        }
        Relationships: []
      }
      contact_messages: {
        Row: {
          author_email: string
          author_type: string
          body: string
          contact_id: string
          created_at: string
          id: string
          source: string
        }
        Insert: {
          author_email: string
          author_type: string
          body: string
          contact_id: string
          created_at?: string
          id?: string
          source?: string
        }
        Update: {
          author_email?: string
          author_type?: string
          body?: string
          contact_id?: string
          created_at?: string
          id?: string
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "contact_messages_contact_id_fkey"
            columns: ["contact_id"]
            isOneToOne: false
            referencedRelation: "contacts"
            referencedColumns: ["id"]
          },
        ]
      }
      contacts: {
        Row: {
          converted_at: string | null
          converted_to_customer_id: string | null
          created_at: string
          email: string
          email_token: string
          id: string
          message: string
          name: string
          phone: string | null
        }
        Insert: {
          converted_at?: string | null
          converted_to_customer_id?: string | null
          created_at?: string
          email: string
          email_token?: string
          id?: string
          message: string
          name: string
          phone?: string | null
        }
        Update: {
          converted_at?: string | null
          converted_to_customer_id?: string | null
          created_at?: string
          email?: string
          email_token?: string
          id?: string
          message?: string
          name?: string
          phone?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "contacts_converted_to_customer_id_fkey"
            columns: ["converted_to_customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "contacts_converted_to_customer_id_fkey"
            columns: ["converted_to_customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      customers: {
        Row: {
          billing_city: string | null
          billing_postcode: string | null
          billing_same_as_site: boolean | null
          billing_street: string | null
          contact_id: string | null
          created_at: string
          id: string
          is_test: boolean
          marketing_opt_out: boolean
          marketing_opt_out_at: string | null
          primary_home_id: string | null
          site_city: string | null
          site_postcode: string | null
          site_street: string | null
          subscription_active: boolean
          subscription_expires_at: string | null
          unsubscribe_token: string
          user_id: string | null
        }
        Insert: {
          billing_city?: string | null
          billing_postcode?: string | null
          billing_same_as_site?: boolean | null
          billing_street?: string | null
          contact_id?: string | null
          created_at?: string
          id?: string
          is_test?: boolean
          marketing_opt_out?: boolean
          marketing_opt_out_at?: string | null
          primary_home_id?: string | null
          site_city?: string | null
          site_postcode?: string | null
          site_street?: string | null
          subscription_active?: boolean
          subscription_expires_at?: string | null
          unsubscribe_token?: string
          user_id?: string | null
        }
        Update: {
          billing_city?: string | null
          billing_postcode?: string | null
          billing_same_as_site?: boolean | null
          billing_street?: string | null
          contact_id?: string | null
          created_at?: string
          id?: string
          is_test?: boolean
          marketing_opt_out?: boolean
          marketing_opt_out_at?: string | null
          primary_home_id?: string | null
          site_city?: string | null
          site_postcode?: string | null
          site_street?: string | null
          subscription_active?: boolean
          subscription_expires_at?: string | null
          unsubscribe_token?: string
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "customers_contact_id_fkey"
            columns: ["contact_id"]
            isOneToOne: false
            referencedRelation: "contacts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "customers_primary_home_id_fkey"
            columns: ["primary_home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      device_instances: {
        Row: {
          controllable: boolean
          created_at: string
          customer_id: string | null
          device_type_id: string
          field_values: Json
          id: string
          include_in_standard_home: boolean
          name: string
          performance_data_device_id: string | null
          priority: number
          shiftable: boolean
          updated_at: string
        }
        Insert: {
          controllable?: boolean
          created_at?: string
          customer_id?: string | null
          device_type_id: string
          field_values?: Json
          id?: string
          include_in_standard_home?: boolean
          name: string
          performance_data_device_id?: string | null
          priority?: number
          shiftable?: boolean
          updated_at?: string
        }
        Update: {
          controllable?: boolean
          created_at?: string
          customer_id?: string | null
          device_type_id?: string
          field_values?: Json
          id?: string
          include_in_standard_home?: boolean
          name?: string
          performance_data_device_id?: string | null
          priority?: number
          shiftable?: boolean
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "device_instances_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "device_instances_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "device_instances_device_type_id_fkey"
            columns: ["device_type_id"]
            isOneToOne: false
            referencedRelation: "device_types"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "device_instances_performance_data_device_id_fkey"
            columns: ["performance_data_device_id"]
            isOneToOne: false
            referencedRelation: "device_instances"
            referencedColumns: ["id"]
          },
        ]
      }
      device_profile_points: {
        Row: {
          capacity_w: number | null
          cop: number | null
          created_at: string
          id: string
          indoor_temp_c: number | null
          input_power_w: number | null
          profile_id: string
          temp_c: number
        }
        Insert: {
          capacity_w?: number | null
          cop?: number | null
          created_at?: string
          id?: string
          indoor_temp_c?: number | null
          input_power_w?: number | null
          profile_id: string
          temp_c: number
        }
        Update: {
          capacity_w?: number | null
          cop?: number | null
          created_at?: string
          id?: string
          indoor_temp_c?: number | null
          input_power_w?: number | null
          profile_id?: string
          temp_c?: number
        }
        Relationships: [
          {
            foreignKeyName: "device_profile_points_profile_id_fkey"
            columns: ["profile_id"]
            isOneToOne: false
            referencedRelation: "device_profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      device_profiles: {
        Row: {
          created_at: string
          data: Json
          device_id: string
          id: string
          metadata: Json | null
          mode: string
          notes: string | null
          profile_kind: string
          source: string | null
          updated_at: string
        }
        Insert: {
          created_at?: string
          data?: Json
          device_id: string
          id?: string
          metadata?: Json | null
          mode?: string
          notes?: string | null
          profile_kind?: string
          source?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          data?: Json
          device_id?: string
          id?: string
          metadata?: Json | null
          mode?: string
          notes?: string | null
          profile_kind?: string
          source?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "device_profiles_device_id_fkey"
            columns: ["device_id"]
            isOneToOne: false
            referencedRelation: "device_instances"
            referencedColumns: ["id"]
          },
        ]
      }
      device_types: {
        Row: {
          created_at: string
          display_name: string
          field_schema: Json
          id: string
          key: string
          simulation_model_key: string
          supported_profile_kinds: Json
        }
        Insert: {
          created_at?: string
          display_name: string
          field_schema: Json
          id?: string
          key: string
          simulation_model_key: string
          supported_profile_kinds?: Json
        }
        Update: {
          created_at?: string
          display_name?: string
          field_schema?: Json
          id?: string
          key?: string
          simulation_model_key?: string
          supported_profile_kinds?: Json
        }
        Relationships: []
      }
      document_sequences: {
        Row: {
          key: string
          next_value: number
        }
        Insert: {
          key: string
          next_value?: number
        }
        Update: {
          key?: string
          next_value?: number
        }
        Relationships: []
      }
      energy_billing_documents: {
        Row: {
          consumption_kwh: number
          created_at: string
          currency: string
          customer_id: string
          document_kind: string
          document_sha256: string
          exported_kwh: number | null
          file_path: string | null
          file_size_bytes: number
          id: string
          invoice_date: string
          invoice_number: string
          mime_type: string
          original_file_name: string
          parser_id: string
          parser_version: number
          peak_demand_kw: number | null
          period_end: string
          period_start: string
          provider_key: string
          provider_name: string
          total_amount_sek: number
          uploaded_by: string
          vat_sek: number | null
        }
        Insert: {
          consumption_kwh: number
          created_at?: string
          currency?: string
          customer_id: string
          document_kind: string
          document_sha256: string
          exported_kwh?: number | null
          file_path?: string | null
          file_size_bytes: number
          id?: string
          invoice_date: string
          invoice_number: string
          mime_type: string
          original_file_name: string
          parser_id: string
          parser_version: number
          peak_demand_kw?: number | null
          period_end: string
          period_start: string
          provider_key: string
          provider_name: string
          total_amount_sek: number
          uploaded_by: string
          vat_sek?: number | null
        }
        Update: {
          consumption_kwh?: number
          created_at?: string
          currency?: string
          customer_id?: string
          document_kind?: string
          document_sha256?: string
          exported_kwh?: number | null
          file_path?: string | null
          file_size_bytes?: number
          id?: string
          invoice_date?: string
          invoice_number?: string
          mime_type?: string
          original_file_name?: string
          parser_id?: string
          parser_version?: number
          peak_demand_kw?: number | null
          period_end?: string
          period_start?: string
          provider_key?: string
          provider_name?: string
          total_amount_sek?: number
          uploaded_by?: string
          vat_sek?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_billing_documents_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_billing_documents_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_billing_line_items: {
        Row: {
          amount_includes_vat: boolean
          amount_sek: number
          category: string
          created_at: string
          document_id: string
          id: string
          label: string
          period_end: string | null
          period_start: string | null
          quantity: number | null
          sort_order: number
          unit: string | null
          unit_price_sek: number | null
        }
        Insert: {
          amount_includes_vat: boolean
          amount_sek: number
          category: string
          created_at?: string
          document_id: string
          id?: string
          label: string
          period_end?: string | null
          period_start?: string | null
          quantity?: number | null
          sort_order: number
          unit?: string | null
          unit_price_sek?: number | null
        }
        Update: {
          amount_includes_vat?: boolean
          amount_sek?: number
          category?: string
          created_at?: string
          document_id?: string
          id?: string
          label?: string
          period_end?: string | null
          period_start?: string | null
          quantity?: number | null
          sort_order?: number
          unit?: string | null
          unit_price_sek?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_billing_line_items_document_id_fkey"
            columns: ["document_id"]
            isOneToOne: false
            referencedRelation: "energy_billing_documents"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_parse_failures: {
        Row: {
          created_at: string
          customer_id: string
          file_category: string
          file_path: string
          file_sha256: string
          file_size_bytes: number
          id: string
          mime_type: string
          original_file_name: string
          retry_imported_at: string | null
          parser_error: string
          uploaded_by: string
        }
        Insert: {
          created_at?: string
          customer_id: string
          file_category: string
          file_path: string
          file_sha256: string
          file_size_bytes: number
          id?: string
          mime_type: string
          original_file_name: string
          retry_imported_at?: string | null
          parser_error: string
          uploaded_by: string
        }
        Update: {
          created_at?: string
          customer_id?: string
          file_category?: string
          file_path?: string
          file_sha256?: string
          file_size_bytes?: number
          id?: string
          mime_type?: string
          original_file_name?: string
          retry_imported_at?: string | null
          parser_error?: string
          uploaded_by?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_parse_failures_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_parse_failures_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_history_notes: {
        Row: {
          created_at: string
          created_by: string
          customer_id: string
          end_date: string | null
          event_text: string
          event_type: string
          home_id: string | null
          id: string
          note_date: string
          updated_at: string
          updated_by: string
        }
        Insert: {
          created_at?: string
          created_by: string
          customer_id: string
          end_date?: string | null
          event_text: string
          event_type?: string
          home_id?: string | null
          id?: string
          note_date: string
          updated_at?: string
          updated_by: string
        }
        Update: {
          created_at?: string
          created_by?: string
          customer_id?: string
          end_date?: string | null
          event_text?: string
          event_type?: string
          home_id?: string | null
          id?: string
          note_date?: string
          updated_at?: string
          updated_by?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_history_notes_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_history_notes_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_declarations: {
        Row: {
          atemp_m2: number | null
          building_energy_kwh_per_year: number | null
          created_at: string
          customer_id: string
          declaration_id: string | null
          energy_class: string
          heating_system: string | null
          home_id: string | null
          id: string
          issued_on: string | null
          measurement_period_end: string | null
          measurement_period_start: string | null
          municipality: string | null
          new_build_requirement_kwh_m2: number | null
          original_file_name: string
          parser_version: number
          posts_kwh: Json
          primary_energy_kwh_m2: number
          primary_energy_kwh_per_year: number | null
          similar_buildings_kwh_m2: number | null
          specific_energy_kwh_m2: number | null
          document_sha256: string
          updated_at: string
          uploaded_by: string
          valid_until: string | null
          ventilation_type: string | null
          weighting_factor: number | null
          year_built: number | null
        }
        Insert: {
          atemp_m2?: number | null
          building_energy_kwh_per_year?: number | null
          created_at?: string
          customer_id: string
          declaration_id?: string | null
          energy_class: string
          heating_system?: string | null
          home_id?: string | null
          id?: string
          issued_on?: string | null
          measurement_period_end?: string | null
          measurement_period_start?: string | null
          municipality?: string | null
          new_build_requirement_kwh_m2?: number | null
          original_file_name: string
          parser_version?: number
          posts_kwh?: Json
          primary_energy_kwh_m2: number
          primary_energy_kwh_per_year?: number | null
          similar_buildings_kwh_m2?: number | null
          specific_energy_kwh_m2?: number | null
          document_sha256: string
          updated_at?: string
          uploaded_by: string
          valid_until?: string | null
          ventilation_type?: string | null
          weighting_factor?: number | null
          year_built?: number | null
        }
        Update: {
          atemp_m2?: number | null
          building_energy_kwh_per_year?: number | null
          created_at?: string
          customer_id?: string
          declaration_id?: string | null
          energy_class?: string
          heating_system?: string | null
          home_id?: string | null
          id?: string
          issued_on?: string | null
          measurement_period_end?: string | null
          measurement_period_start?: string | null
          municipality?: string | null
          new_build_requirement_kwh_m2?: number | null
          original_file_name?: string
          parser_version?: number
          posts_kwh?: Json
          primary_energy_kwh_m2?: number
          primary_energy_kwh_per_year?: number | null
          similar_buildings_kwh_m2?: number | null
          specific_energy_kwh_m2?: number | null
          document_sha256?: string
          updated_at?: string
          uploaded_by?: string
          valid_until?: string | null
          ventilation_type?: string | null
          weighting_factor?: number | null
          year_built?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_declarations_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_declarations_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_device_readings: {
        Row: {
          category: string
          created_at: string
          customer_id: string
          device_token_id: string | null
          id: string
          kwh: number
          reading_date: string
          updated_at: string
        }
        Insert: {
          category: string
          created_at?: string
          customer_id: string
          device_token_id?: string | null
          id?: string
          kwh: number
          reading_date: string
          updated_at?: string
        }
        Update: {
          category?: string
          created_at?: string
          customer_id?: string
          device_token_id?: string | null
          id?: string
          kwh?: number
          reading_date?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_device_readings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_device_readings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_device_readings_device_token_id_fkey"
            columns: ["device_token_id"]
            isOneToOne: false
            referencedRelation: "ha_device_tokens"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_supplier_daily_costs: {
        Row: {
          cost_date: string
          created_at: string
          customer_id: string
          device_token_id: string | null
          export_credit_sek: number
          export_kwh: number
          id: string
          import_cost_sek: number
          import_kwh: number
          priced_hours: number
          updated_at: string
        }
        Insert: {
          cost_date: string
          created_at?: string
          customer_id: string
          device_token_id?: string | null
          export_credit_sek?: number
          export_kwh?: number
          id?: string
          import_cost_sek: number
          import_kwh: number
          priced_hours: number
          updated_at?: string
        }
        Update: {
          cost_date?: string
          created_at?: string
          customer_id?: string
          device_token_id?: string | null
          export_credit_sek?: number
          export_kwh?: number
          id?: string
          import_cost_sek?: number
          import_kwh?: number
          priced_hours?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_supplier_daily_costs_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_supplier_daily_costs_device_token_id_fkey"
            columns: ["device_token_id"]
            isOneToOne: false
            referencedRelation: "ha_device_tokens"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_tariff_calculations: {
        Row: {
          billing_month: string
          calculation_model: string
          calculation_version: number
          components: Json
          coverage_end: string
          coverage_start: string
          created_at: string
          currency: string
          customer_id: string
          device_token_id: string | null
          grid_export_kwh: number
          grid_import_kwh: number
          id: string
          input_hash: string
          is_complete: boolean
          missing_days: Json
          peak_demand_kw: number | null
          tariff_revisions: Json
          total_amount_sek: number
          updated_at: string
        }
        Insert: {
          billing_month: string
          calculation_model: string
          calculation_version: number
          components: Json
          coverage_end: string
          coverage_start: string
          created_at?: string
          currency?: string
          customer_id: string
          device_token_id?: string | null
          grid_export_kwh?: number
          grid_import_kwh: number
          id?: string
          input_hash: string
          is_complete?: boolean
          missing_days?: Json
          peak_demand_kw?: number | null
          tariff_revisions: Json
          total_amount_sek: number
          updated_at?: string
        }
        Update: {
          billing_month?: string
          calculation_model?: string
          calculation_version?: number
          components?: Json
          coverage_end?: string
          coverage_start?: string
          created_at?: string
          currency?: string
          customer_id?: string
          device_token_id?: string | null
          grid_export_kwh?: number
          grid_import_kwh?: number
          id?: string
          input_hash?: string
          is_complete?: boolean
          missing_days?: Json
          peak_demand_kw?: number | null
          tariff_revisions?: Json
          total_amount_sek?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_tariff_calculations_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_tariff_calculations_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_tariff_calculations_device_token_id_fkey"
            columns: ["device_token_id"]
            isOneToOne: false
            referencedRelation: "ha_device_tokens"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_tariff_profiles: {
        Row: {
          created_at: string
          currency: string
          display_name: string
          id: string
          provider_key: string
          provider_name: string
          tariff_key: string
        }
        Insert: {
          created_at?: string
          currency?: string
          display_name: string
          id?: string
          provider_key: string
          provider_name: string
          tariff_key: string
        }
        Update: {
          created_at?: string
          currency?: string
          display_name?: string
          id?: string
          provider_key?: string
          provider_name?: string
          tariff_key?: string
        }
        Relationships: []
      }
      energy_tariff_settings: {
        Row: {
          connection_type: string
          energy_tax_reduced: boolean
          export_vat_registered: boolean
          grid_area: string
          id: boolean
          include_vat: boolean
          profile_id: string
          updated_at: string
          updated_by: string | null
        }
        Insert: {
          connection_type?: string
          energy_tax_reduced?: boolean
          export_vat_registered?: boolean
          grid_area: string
          id?: boolean
          include_vat?: boolean
          profile_id: string
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          connection_type?: string
          energy_tax_reduced?: boolean
          export_vat_registered?: boolean
          grid_area?: string
          id?: boolean
          include_vat?: boolean
          profile_id?: string
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_tariff_settings_profile_id_fkey"
            columns: ["profile_id"]
            isOneToOne: true
            referencedRelation: "energy_tariff_profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_tariff_versions: {
        Row: {
          calculation_model: string
          created_at: string
          definition: Json
          id: string
          profile_id: string
          published_at: string
          revision: string
          source_url: string
          valid_from: string
          valid_to: string | null
        }
        Insert: {
          calculation_model: string
          created_at?: string
          definition: Json
          id?: string
          profile_id: string
          published_at?: string
          revision: string
          source_url: string
          valid_from: string
          valid_to?: string | null
        }
        Update: {
          calculation_model?: string
          created_at?: string
          definition?: Json
          id?: string
          profile_id?: string
          published_at?: string
          revision?: string
          source_url?: string
          valid_from?: string
          valid_to?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_tariff_versions_profile_id_fkey"
            columns: ["profile_id"]
            isOneToOne: false
            referencedRelation: "energy_tariff_profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_usage_import_batches: {
        Row: {
          created_at: string
          customer_id: string
          file_sha256: string
          id: string
          imported_by: string
          original_file_name: string
          reading_count: number
          reading_kind: string
        }
        Insert: {
          created_at?: string
          customer_id: string
          file_sha256: string
          id?: string
          imported_by: string
          original_file_name: string
          reading_count: number
          reading_kind: string
        }
        Update: {
          created_at?: string
          customer_id?: string
          file_sha256?: string
          id?: string
          imported_by?: string
          original_file_name?: string
          reading_count?: number
          reading_kind?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_usage_import_batches_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_usage_import_batches_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_usage_readings: {
        Row: {
          consumption_kwh: number
          created_at: string
          customer_id: string
          id: string
          reading_date: string
          reading_kind: string
          source_import_id: string
          updated_at: string
        }
        Insert: {
          consumption_kwh: number
          created_at?: string
          customer_id: string
          id?: string
          reading_date: string
          reading_kind: string
          source_import_id: string
          updated_at?: string
        }
        Update: {
          consumption_kwh?: number
          created_at?: string
          customer_id?: string
          id?: string
          reading_date?: string
          reading_kind?: string
          source_import_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_usage_readings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_usage_readings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_usage_readings_source_import_id_fkey"
            columns: ["source_import_id"]
            isOneToOne: false
            referencedRelation: "energy_usage_import_batches"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_actual_slots: {
        Row: {
          battery_charge_kwh: number | null
          battery_discharge_kwh: number | null
          battery_soc: number | null
          customer_id: string
          device_token_id: string | null
          ev_charging_kwh: number | null
          ev_soc: number | null
          grid_export_kwh: number | null
          grid_import_kwh: number | null
          home_id: string
          hot_water_kwh: number | null
          id: string
          pool_heating_kwh: number | null
          quality: Json
          received_at: string
          solar_production_kwh: number | null
          start_ts: string
          total_load_kwh: number | null
        }
        Insert: {
          battery_charge_kwh?: number | null
          battery_discharge_kwh?: number | null
          battery_soc?: number | null
          customer_id: string
          device_token_id?: string | null
          ev_charging_kwh?: number | null
          ev_soc?: number | null
          grid_export_kwh?: number | null
          grid_import_kwh?: number | null
          home_id: string
          hot_water_kwh?: number | null
          id?: string
          pool_heating_kwh?: number | null
          quality?: Json
          received_at?: string
          solar_production_kwh?: number | null
          start_ts: string
          total_load_kwh?: number | null
        }
        Update: {
          battery_charge_kwh?: number | null
          battery_discharge_kwh?: number | null
          battery_soc?: number | null
          customer_id?: string
          device_token_id?: string | null
          ev_charging_kwh?: number | null
          ev_soc?: number | null
          grid_export_kwh?: number | null
          grid_import_kwh?: number | null
          home_id?: string
          hot_water_kwh?: number | null
          id?: string
          pool_heating_kwh?: number | null
          quality?: Json
          received_at?: string
          solar_production_kwh?: number | null
          start_ts?: string
          total_load_kwh?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_actual_slots_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_actual_slots_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_actual_slots_device_token_id_fkey"
            columns: ["device_token_id"]
            isOneToOne: false
            referencedRelation: "ha_device_tokens"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_device_slots: {
        Row: {
          customer_id: string
          device_id: string
          device_token_id: string | null
          energy_kwh: number
          heat_kwh: number | null
          home_id: string
          id: string
          power_setting: number | null
          quality: Json
          received_at: string
          start_ts: string
        }
        Insert: {
          customer_id: string
          device_id: string
          device_token_id?: string | null
          energy_kwh: number
          heat_kwh?: number | null
          home_id: string
          id?: string
          power_setting?: number | null
          quality?: Json
          received_at?: string
          start_ts: string
        }
        Update: {
          customer_id?: string
          device_id?: string
          device_token_id?: string | null
          energy_kwh?: number
          heat_kwh?: number | null
          home_id?: string
          id?: string
          power_setting?: number | null
          quality?: Json
          received_at?: string
          start_ts?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_device_slots_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_device_slots_device_id_fkey"
            columns: ["device_id"]
            isOneToOne: false
            referencedRelation: "energy_optimisation_devices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_device_slots_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_comfort_schedules: {
        Row: {
          customer_id: string
          high_temperature_c: number
          home_id: string
          id: string
          low_temperature_c: number
          off_above_dew_point: boolean
          off_temperature_c: number
          room_key: string
          room_name: string
          source: string
          updated_at: string
          weekday_modes: Json
          weekend_modes: Json
        }
        Insert: {
          customer_id: string
          high_temperature_c?: number
          home_id: string
          id?: string
          low_temperature_c?: number
          off_above_dew_point?: boolean
          off_temperature_c?: number
          room_key: string
          room_name: string
          source?: string
          updated_at?: string
          weekday_modes?: Json
          weekend_modes?: Json
        }
        Update: {
          customer_id?: string
          high_temperature_c?: number
          home_id?: string
          id?: string
          low_temperature_c?: number
          off_above_dew_point?: boolean
          off_temperature_c?: number
          room_key?: string
          room_name?: string
          source?: string
          updated_at?: string
          weekday_modes?: Json
          weekend_modes?: Json
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_comfort_schedules_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_comfort_schedules_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_value_curves: {
        Row: {
          customer_id: string
          generation_mode: "custom" | "price_only" | "balanced"
          home_id: string
          id: string
          urgent_price_multiplier: number | null
          max_value_sek_per_kwh: number | null
          points: Json
          store_key: string
          unit: string
          updated_at: string
          updated_by: string | null
        }
        Insert: {
          customer_id: string
          generation_mode?: "custom" | "price_only" | "balanced"
          home_id: string
          id?: string
          urgent_price_multiplier?: number | null
          max_value_sek_per_kwh?: number | null
          points: Json
          store_key: string
          unit: string
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          customer_id?: string
          generation_mode?: "custom" | "price_only" | "balanced"
          home_id?: string
          id?: string
          urgent_price_multiplier?: number | null
          max_value_sek_per_kwh?: number | null
          points?: Json
          store_key?: string
          unit?: string
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_value_curves_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_value_curves_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_comfort_targets: {
        Row: {
          customer_id: string
          ev_target_km: number
          ev_floor_soc: number
          ev_target_soc: number
          home_id: string
          pool_target_c: number
          updated_at: string
          updated_by: string | null
        }
        Insert: {
          customer_id: string
          ev_target_km?: number
          ev_floor_soc?: number
          ev_target_soc?: number
          home_id: string
          pool_target_c?: number
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          customer_id?: string
          ev_target_km?: number
          ev_floor_soc?: number
          ev_target_soc?: number
          home_id?: string
          pool_target_c?: number
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_comfort_targets_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_comfort_targets_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: true
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_value_settings: {
        Row: {
          battery_degradation_sek_per_kwh: number
          customer_id: string
          home_id: string
          updated_at: string
          updated_by: string | null
          vehicle_fallback_sek_per_km: number | null
        }
        Insert: {
          battery_degradation_sek_per_kwh?: number
          customer_id: string
          home_id: string
          updated_at?: string
          updated_by?: string | null
          vehicle_fallback_sek_per_km?: number | null
        }
        Update: {
          battery_degradation_sek_per_kwh?: number
          customer_id?: string
          home_id?: string
          updated_at?: string
          updated_by?: string | null
          vehicle_fallback_sek_per_km?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_value_settings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_value_settings_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: true
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_zone_models: {
        Row: {
          background_gain_c_per_h: number | null
          cooling_constant_per_h: number | null
          customer_id: string
          fitted_at: string
          gain_c_per_wh: number | null
          heat_loss_w_per_c: number | null
          heating_rate_c_per_h: number | null
          home_id: string
          id: string
          r2: number | null
          rejection_reason: string | null
          residual_std_c: number | null
          room_key: string
          room_name: string
          sample_count: number
          thermal_capacity_wh_per_c: number | null
          time_constant_h: number | null
          trained: boolean
          training_from: string
          training_to: string
        }
        Insert: {
          background_gain_c_per_h?: number | null
          cooling_constant_per_h?: number | null
          customer_id: string
          fitted_at?: string
          gain_c_per_wh?: number | null
          heat_loss_w_per_c?: number | null
          heating_rate_c_per_h?: number | null
          home_id: string
          id?: string
          r2?: number | null
          rejection_reason?: string | null
          residual_std_c?: number | null
          room_key: string
          room_name: string
          sample_count: number
          thermal_capacity_wh_per_c?: number | null
          time_constant_h?: number | null
          trained: boolean
          training_from: string
          training_to: string
        }
        Update: {
          background_gain_c_per_h?: number | null
          cooling_constant_per_h?: number | null
          customer_id?: string
          fitted_at?: string
          gain_c_per_wh?: number | null
          heat_loss_w_per_c?: number | null
          heating_rate_c_per_h?: number | null
          home_id?: string
          id?: string
          r2?: number | null
          rejection_reason?: string | null
          residual_std_c?: number | null
          room_key?: string
          room_name?: string
          sample_count?: number
          thermal_capacity_wh_per_c?: number | null
          time_constant_h?: number | null
          trained?: boolean
          training_from?: string
          training_to?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_zone_models_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_zone_models_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_device_operating_points: {
        Row: {
          customer_id: string
          device_key: string
          fitted_at: string | null
          home_id: string
          last_attempted_at: string | null
          last_fit_attempt: Json | null
          model_revision: number
          operating_points: Json | null
        }
        Insert: {
          customer_id: string
          device_key: string
          fitted_at?: string | null
          home_id: string
          last_attempted_at?: string | null
          last_fit_attempt?: Json | null
          model_revision?: number
          operating_points?: Json | null
        }
        Update: {
          customer_id?: string
          device_key?: string
          fitted_at?: string | null
          home_id?: string
          last_attempted_at?: string | null
          last_fit_attempt?: Json | null
          model_revision?: number
          operating_points?: Json | null
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_device_operating_points_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_device_operating_points_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_devices: {
        Row: {
          app_setup: Json | null
          active_power_w: number | null
          category: string
          colour: string
          control_type_override: string | null
          customer_id: string
          device_key: string
          device_token_id: string | null
          first_seen_at: string
          home_id: string
          id: string
          inference: Json
          last_seen_at: string
          load_type_override: string
          mapped_control_type: string | null
          mapping_error: string | null
          mapping_reported_at: string | null
          mapping_status: string
          mapping_summary: Json
          name: string
          planning_choice_at: string | null
          planning_role_override: string
          profile_sample_count: number
          retired_at: string | null
          statistic_id: string
          suggested_control_type: string | null
          suggested_load_type: string
          suggested_planning_role: string
        }
        Insert: {
          app_setup?: Json | null
          active_power_w?: number | null
          category: string
          colour?: string
          control_type_override?: string | null
          customer_id: string
          device_key: string
          device_token_id?: string | null
          first_seen_at?: string
          home_id: string
          id?: string
          inference?: Json
          last_seen_at?: string
          load_type_override: string
          mapped_control_type?: string | null
          mapping_error?: string | null
          mapping_reported_at?: string | null
          mapping_status?: string
          mapping_summary?: Json
          name: string
          planning_choice_at?: string | null
          planning_role_override: string
          profile_sample_count?: number
          retired_at?: string | null
          statistic_id: string
          suggested_control_type?: string | null
          suggested_load_type: string
          suggested_planning_role?: string
        }
        Update: {
          app_setup?: Json | null
          active_power_w?: number | null
          category?: string
          colour?: string
          control_type_override?: string | null
          customer_id?: string
          device_key?: string
          device_token_id?: string | null
          first_seen_at?: string
          home_id?: string
          id?: string
          inference?: Json
          last_seen_at?: string
          load_type_override?: string
          mapped_control_type?: string | null
          mapping_error?: string | null
          mapping_reported_at?: string | null
          mapping_status?: string
          mapping_summary?: Json
          name?: string
          planning_choice_at?: string | null
          planning_role_override?: string
          profile_sample_count?: number
          retired_at?: string | null
          statistic_id?: string
          suggested_control_type?: string | null
          suggested_load_type?: string
          suggested_planning_role?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_devices_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_devices_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_current: {
        Row: {
          fixed_plan: Json | null
          fixed_plan_revision: number
          fixed_plan_generation_revision: number
          binding_until: string
          captured_at: string
          customer_id: string
          generation_request_id: string | null
          ha_ack_error: Json | null
          ha_ack_request_id: string | null
          ha_runtime: Json | null
          ha_runtime_received_at: string | null
          ha_ack_status: string
          ha_acknowledged_at: string | null
          ha_integration_version: string | null
          home_id: string
          input_hash: string
          issued_at: string
          model_version: string
          plan: Json
          plan_id: string | null
          plan_schema_version: number | null
          replan_completed_request_id: string | null
          replan_error: string | null
          replan_request_id: string | null
          replan_requested_at: string | null
          snapshot: Json
          snapshot_id: string
          status: string
          updated_at: string
          valid_until: string
        }
        Insert: {
          fixed_plan?: Json | null
          fixed_plan_revision?: number
          fixed_plan_generation_revision?: number
          binding_until: string
          captured_at: string
          customer_id: string
          generation_request_id?: string | null
          ha_ack_error?: Json | null
          ha_ack_request_id?: string | null
          ha_runtime?: Json | null
          ha_runtime_received_at?: string | null
          ha_ack_status?: string
          ha_acknowledged_at?: string | null
          ha_integration_version?: string | null
          home_id: string
          input_hash: string
          issued_at: string
          model_version: string
          plan: Json
          plan_id?: string | null
          plan_schema_version?: number | null
          replan_completed_request_id?: string | null
          replan_error?: string | null
          replan_request_id?: string | null
          replan_requested_at?: string | null
          snapshot: Json
          snapshot_id: string
          status: string
          updated_at?: string
          valid_until: string
        }
        Update: {
          fixed_plan?: Json | null
          fixed_plan_revision?: number
          fixed_plan_generation_revision?: number
          binding_until?: string
          captured_at?: string
          customer_id?: string
          generation_request_id?: string | null
          ha_ack_error?: Json | null
          ha_ack_request_id?: string | null
          ha_runtime?: Json | null
          ha_runtime_received_at?: string | null
          ha_ack_status?: string
          ha_acknowledged_at?: string | null
          ha_integration_version?: string | null
          home_id?: string
          input_hash?: string
          issued_at?: string
          model_version?: string
          plan?: Json
          plan_id?: string | null
          plan_schema_version?: number | null
          replan_completed_request_id?: string | null
          replan_error?: string | null
          replan_request_id?: string | null
          replan_requested_at?: string | null
          snapshot?: Json
          snapshot_id?: string
          status?: string
          updated_at?: string
          valid_until?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_current_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_current_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: true
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_planning_log: {
        Row: {
          id: string
          sequence: number
          home_id: string
          customer_id: string
          event_key: string
          occurred_at: string
          last_seen_at: string
          kind: string
          severity: string
          state: string
          reason: Json
          details: Json
          occurrences: number
        }
        Insert: {
          id?: string
          sequence?: never
          home_id: string
          customer_id: string
          event_key: string
          occurred_at?: string
          last_seen_at?: string
          kind: string
          severity: string
          state: string
          reason: Json
          details?: Json
          occurrences?: number
        }
        Update: {
          id?: string
          sequence?: never
          home_id?: string
          customer_id?: string
          event_key?: string
          occurred_at?: string
          last_seen_at?: string
          kind?: string
          severity?: string
          state?: string
          reason?: Json
          details?: Json
          occurrences?: number
        }
        Relationships: []
      }
      energy_replan_events: {
        Row: {
          id: string
          sequence: number
          home_id: string
          customer_id: string
          event_key: string
          occurred_at: string
          request_id: string | null
          job_id: string | null
          snapshot_id: string | null
          reference_plan_id: string | null
          plan_id: string | null
          event: string
          source: string
          forced: boolean
          actor_id: string | null
          reason: Json
          details: Json
        }
        Insert: {
          id?: string
          sequence?: never
          home_id: string
          customer_id: string
          event_key: string
          occurred_at?: string
          request_id?: string | null
          job_id?: string | null
          snapshot_id?: string | null
          reference_plan_id?: string | null
          plan_id?: string | null
          event: string
          source: string
          forced: boolean
          actor_id?: string | null
          reason: Json
          details?: Json
        }
        Update: {
          id?: string
          sequence?: never
          home_id?: string
          customer_id?: string
          event_key?: string
          occurred_at?: string
          request_id?: string | null
          job_id?: string | null
          snapshot_id?: string | null
          reference_plan_id?: string | null
          plan_id?: string | null
          event?: string
          source?: string
          forced?: boolean
          actor_id?: string | null
          reason?: Json
          details?: Json
        }
        Relationships: []
      }
      energy_optimisation_plan_runs: {
        Row: {
          customer_id: string
          generation_request_id: string | null
          ha_ack_error: Json | null
          ha_ack_request_id: string | null
          ha_ack_status: string
          ha_acknowledged_at: string | null
          ha_integration_version: string | null
          home_id: string
          id: string
          input_hash: string
          issued_at: string
          model_version: string
          plan_schema_version: number | null
          snapshot_id: string
          status: string
          summary: Json
          validation_errors: string[]
        }
        Insert: {
          customer_id: string
          generation_request_id?: string | null
          ha_ack_error?: Json | null
          ha_ack_request_id?: string | null
          ha_ack_status?: string
          ha_acknowledged_at?: string | null
          ha_integration_version?: string | null
          home_id: string
          id: string
          input_hash: string
          issued_at: string
          model_version: string
          plan_schema_version?: number | null
          snapshot_id: string
          status: string
          summary: Json
          validation_errors?: string[]
        }
        Update: {
          customer_id?: string
          generation_request_id?: string | null
          ha_ack_error?: Json | null
          ha_ack_request_id?: string | null
          ha_ack_status?: string
          ha_acknowledged_at?: string | null
          ha_integration_version?: string | null
          home_id?: string
          id?: string
          input_hash?: string
          issued_at?: string
          model_version?: string
          plan_schema_version?: number | null
          snapshot_id?: string
          status?: string
          summary?: Json
          validation_errors?: string[]
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_plan_runs_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_plan_runs_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_optimisation_price_slots: {
        Row: {
          customer_id: string
          device_token_id: string | null
          export_price_sek_per_kwh: number
          home_id: string
          id: string
          import_price_sek_per_kwh: number
          received_at: string
          source: string
          start_ts: string
        }
        Insert: {
          customer_id: string
          device_token_id?: string | null
          export_price_sek_per_kwh: number
          home_id: string
          id?: string
          import_price_sek_per_kwh: number
          received_at?: string
          source: string
          start_ts: string
        }
        Update: {
          customer_id?: string
          device_token_id?: string | null
          export_price_sek_per_kwh?: number
          home_id?: string
          id?: string
          import_price_sek_per_kwh?: number
          received_at?: string
          source?: string
          start_ts?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_optimisation_price_slots_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_price_slots_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_optimisation_price_slots_device_token_id_fkey"
            columns: ["device_token_id"]
            isOneToOne: false
            referencedRelation: "ha_device_tokens"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_weather_datasets: {
        Row: {
          created_at: string
          dataset_key: string
          display_name: string
          last_observation_date: string | null
          last_synced_at: string | null
          latitude: number
          longitude: number
          source_name: string
          source_url: string
          station_id: string
          sync_error: string | null
          sync_started_at: string | null
          unit: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          dataset_key: string
          display_name: string
          last_observation_date?: string | null
          last_synced_at?: string | null
          latitude: number
          longitude: number
          source_name: string
          source_url: string
          station_id: string
          sync_error?: string | null
          sync_started_at?: string | null
          unit?: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          dataset_key?: string
          display_name?: string
          last_observation_date?: string | null
          last_synced_at?: string | null
          latitude?: number
          longitude?: number
          source_name?: string
          source_url?: string
          station_id?: string
          sync_error?: string | null
          sync_started_at?: string | null
          unit?: string
          updated_at?: string
        }
        Relationships: []
      }
      energy_weather_observations: {
        Row: {
          created_at: string
          dataset_key: string
          id: string
          observed_on: string
          quality_code: string | null
          temperature_c: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          dataset_key: string
          id?: string
          observed_on: string
          quality_code?: string | null
          temperature_c: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          dataset_key?: string
          id?: string
          observed_on?: string
          quality_code?: string | null
          temperature_c?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_weather_observations_dataset_key_fkey"
            columns: ["dataset_key"]
            isOneToOne: false
            referencedRelation: "energy_weather_datasets"
            referencedColumns: ["dataset_key"]
          },
        ]
      }
      energy_optimisation_home_planning: {
        Row: { home_id: string; customer_id: string; battery_present: boolean; battery_included: boolean; battery_choice_at: string | null }
        Insert: { home_id: string; customer_id: string; battery_present?: boolean; battery_included?: boolean; battery_choice_at?: string | null }
        Update: { battery_present?: boolean; battery_included?: boolean; battery_choice_at?: string | null }
        Relationships: []
      }
      energy_home_settings: {
        Row: {
          created_at: string
          customer_id: string
          derived: Json
          home_id: string
          id: string
          overrides: Json
          tariff_instance_id: string | null
          thermal_capacity_class: string | null
          ua_w_per_k: number | null
          updated_at: string
        }
        Insert: {
          created_at?: string
          customer_id: string
          derived?: Json
          home_id: string
          id?: string
          overrides?: Json
          tariff_instance_id?: string | null
          thermal_capacity_class?: string | null
          ua_w_per_k?: number | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          customer_id?: string
          derived?: Json
          home_id?: string
          id?: string
          overrides?: Json
          tariff_instance_id?: string | null
          thermal_capacity_class?: string | null
          ua_w_per_k?: number | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_home_settings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_home_settings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_home_settings_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: true
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_home_settings_tariff_instance_id_fkey"
            columns: ["tariff_instance_id"]
            isOneToOne: false
            referencedRelation: "tariff_instances"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_normalized_series: {
        Row: {
          created_at: string
          end_ts: string
          id: string
          quality: Json | null
          raw_upload_id: string | null
          series_kind: string
          start_ts: string
          step_seconds: number
          timezone: string
          values_w: Json
        }
        Insert: {
          created_at?: string
          end_ts: string
          id?: string
          quality?: Json | null
          raw_upload_id?: string | null
          series_kind: string
          start_ts: string
          step_seconds?: number
          timezone?: string
          values_w?: Json
        }
        Update: {
          created_at?: string
          end_ts?: string
          id?: string
          quality?: Json | null
          raw_upload_id?: string | null
          series_kind?: string
          start_ts?: string
          step_seconds?: number
          timezone?: string
          values_w?: Json
        }
        Relationships: [
          {
            foreignKeyName: "energy_normalized_series_raw_upload_id_fkey"
            columns: ["raw_upload_id"]
            isOneToOne: false
            referencedRelation: "energy_raw_uploads"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_raw_uploads: {
        Row: {
          created_at: string
          detected_columns: Json | null
          device_id: string | null
          file_path: string
          file_type: string | null
          house_id: string | null
          id: string
          template_id: string | null
          uploaded_by: string
        }
        Insert: {
          created_at?: string
          detected_columns?: Json | null
          device_id?: string | null
          file_path: string
          file_type?: string | null
          house_id?: string | null
          id?: string
          template_id?: string | null
          uploaded_by: string
        }
        Update: {
          created_at?: string
          detected_columns?: Json | null
          device_id?: string | null
          file_path?: string
          file_type?: string | null
          house_id?: string | null
          id?: string
          template_id?: string | null
          uploaded_by?: string
        }
        Relationships: []
      }
      ha_device_tokens: {
        Row: {
          created_at: string
          customer_id: string
          device_name: string
          id: string
          home_id: string
          last_seen_at: string | null
          revoked_at: string | null
          token_hash: string
        }
        Insert: {
          created_at?: string
          customer_id: string
          device_name?: string
          id?: string
          home_id: string
          last_seen_at?: string | null
          revoked_at?: string | null
          token_hash: string
        }
        Update: {
          created_at?: string
          customer_id?: string
          device_name?: string
          id?: string
          home_id?: string
          last_seen_at?: string | null
          revoked_at?: string | null
          token_hash?: string
        }
        Relationships: [
          {
            foreignKeyName: "ha_device_tokens_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "ha_device_tokens_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "ha_device_tokens_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      ha_pairing_codes: {
        Row: {
          code_hash: string
          created_at: string
          created_by: string
          customer_id: string
          expires_at: string
          id: string
          home_id: string
          used_at: string | null
        }
        Insert: {
          code_hash: string
          created_at?: string
          created_by: string
          customer_id: string
          expires_at: string
          id?: string
          home_id: string
          used_at?: string | null
        }
        Update: {
          code_hash?: string
          created_at?: string
          created_by?: string
          customer_id?: string
          expires_at?: string
          id?: string
          home_id?: string
          used_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "ha_pairing_codes_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "ha_pairing_codes_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "ha_pairing_codes_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      home_answers: {
        Row: {
          answer_text: string
          answer_value: Json | null
          customer_id: string
          home_id: string
          id: string
          question_id: string
          updated_at: string
          updated_by: string | null
        }
        Insert: {
          answer_text?: string
          answer_value?: Json | null
          customer_id: string
          home_id: string
          id?: string
          question_id: string
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          answer_text?: string
          answer_value?: Json | null
          customer_id?: string
          home_id?: string
          id?: string
          question_id?: string
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "home_answers_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "home_answers_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "home_answers_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "home_answers_question_id_fkey"
            columns: ["question_id"]
            isOneToOne: false
            referencedRelation: "home_questions"
            referencedColumns: ["id"]
          },
        ]
      }
      home_device_assignments: {
        Row: {
          created_at: string
          device_instance_id: string
          home_id: string
          id: string
          quantity: number
        }
        Insert: {
          created_at?: string
          device_instance_id: string
          home_id: string
          id?: string
          quantity?: number
        }
        Update: {
          created_at?: string
          device_instance_id?: string
          home_id?: string
          id?: string
          quantity?: number
        }
        Relationships: [
          {
            foreignKeyName: "home_device_assignments_device_instance_id_fkey"
            columns: ["device_instance_id"]
            isOneToOne: false
            referencedRelation: "device_instances"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "home_device_assignments_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      home_photos: {
        Row: {
          annotation_text: string | null
          customer_id: string
          height: number | null
          home_id: string | null
          id: string
          original_filename: string | null
          storage_path: string
          uploaded_at: string
          uploaded_by: string | null
          visible_to_customer: boolean
          width: number | null
        }
        Insert: {
          annotation_text?: string | null
          customer_id: string
          height?: number | null
          home_id?: string | null
          id?: string
          original_filename?: string | null
          storage_path: string
          uploaded_at?: string
          uploaded_by?: string | null
          visible_to_customer?: boolean
          width?: number | null
        }
        Update: {
          annotation_text?: string | null
          customer_id?: string
          height?: number | null
          home_id?: string | null
          id?: string
          original_filename?: string | null
          storage_path?: string
          uploaded_at?: string
          uploaded_by?: string | null
          visible_to_customer?: boolean
          width?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "home_photos_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "home_photos_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "home_photos_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      home_profile_draft_answers: {
        Row: {
          answer_text: string
          answer_value: Json | null
          created_at: string
          email: string
          id: string
          question_id: string
        }
        Insert: {
          answer_text: string
          answer_value?: Json | null
          created_at?: string
          email: string
          id?: string
          question_id: string
        }
        Update: {
          answer_text?: string
          answer_value?: Json | null
          created_at?: string
          email?: string
          id?: string
          question_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "home_profile_draft_answers_question_id_fkey"
            columns: ["question_id"]
            isOneToOne: false
            referencedRelation: "home_questions"
            referencedColumns: ["id"]
          },
        ]
      }
      home_question_display_rules: {
        Row: {
          compare_value: Json | null
          created_at: string
          depends_on_question_id: string
          id: string
          logic_group: number
          operator: string
          question_id: string
        }
        Insert: {
          compare_value?: Json | null
          created_at?: string
          depends_on_question_id: string
          id?: string
          logic_group?: number
          operator: string
          question_id: string
        }
        Update: {
          compare_value?: Json | null
          created_at?: string
          depends_on_question_id?: string
          id?: string
          logic_group?: number
          operator?: string
          question_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "home_question_display_rules_depends_on_question_id_fkey"
            columns: ["depends_on_question_id"]
            isOneToOne: false
            referencedRelation: "home_questions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "home_question_display_rules_question_id_fkey"
            columns: ["question_id"]
            isOneToOne: false
            referencedRelation: "home_questions"
            referencedColumns: ["id"]
          },
        ]
      }
      home_question_options: {
        Row: {
          created_at: string
          id: string
          label_en: string
          label_sv: string
          order_index: number
          question_id: string
          value: string
        }
        Insert: {
          created_at?: string
          id?: string
          label_en?: string
          label_sv: string
          order_index?: number
          question_id: string
          value: string
        }
        Update: {
          created_at?: string
          id?: string
          label_en?: string
          label_sv?: string
          order_index?: number
          question_id?: string
          value?: string
        }
        Relationships: [
          {
            foreignKeyName: "home_question_options_question_id_fkey"
            columns: ["question_id"]
            isOneToOne: false
            referencedRelation: "home_questions"
            referencedColumns: ["id"]
          },
        ]
      }
      home_questions: {
        Row: {
          allow_other: boolean
          created_at: string
          display_on_contact_form: boolean
          id: string
          is_active: boolean
          order_index: number
          parent_question_id: string | null
          question_text: string
          question_text_en: string
          question_type: string
          semantic_key: string | null
          sort_order: number
        }
        Insert: {
          allow_other?: boolean
          created_at?: string
          display_on_contact_form?: boolean
          id?: string
          is_active?: boolean
          order_index?: number
          parent_question_id?: string | null
          question_text: string
          question_text_en?: string
          question_type?: string
          semantic_key?: string | null
          sort_order?: number
        }
        Update: {
          allow_other?: boolean
          created_at?: string
          display_on_contact_form?: boolean
          id?: string
          is_active?: boolean
          order_index?: number
          parent_question_id?: string | null
          question_text?: string
          question_text_en?: string
          question_type?: string
          semantic_key?: string | null
          sort_order?: number
        }
        Relationships: [
          {
            foreignKeyName: "home_questions_parent_question_id_fkey"
            columns: ["parent_question_id"]
            isOneToOne: false
            referencedRelation: "home_questions"
            referencedColumns: ["id"]
          },
        ]
      }
      homes: {
        Row: {
          address_text: string | null
          created_at: string
          customer_id: string
          id: string
          name: string
        }
        Insert: {
          address_text?: string | null
          created_at?: string
          customer_id: string
          id?: string
          name: string
        }
        Update: {
          address_text?: string | null
          created_at?: string
          customer_id?: string
          id?: string
          name?: string
        }
        Relationships: [
          {
            foreignKeyName: "homes_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "homes_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      invoice_events: {
        Row: {
          created_at: string
          created_by: string | null
          event_type: string
          id: string
          invoice_id: string
          metadata: Json | null
        }
        Insert: {
          created_at?: string
          created_by?: string | null
          event_type: string
          id?: string
          invoice_id: string
          metadata?: Json | null
        }
        Update: {
          created_at?: string
          created_by?: string | null
          event_type?: string
          id?: string
          invoice_id?: string
          metadata?: Json | null
        }
        Relationships: [
          {
            foreignKeyName: "invoice_events_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoice_computed_totals"
            referencedColumns: ["invoice_id"]
          },
          {
            foreignKeyName: "invoice_events_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
        ]
      }
      invoice_line_items: {
        Row: {
          category: string | null
          created_at: string
          description: string
          id: string
          invoice_id: string
          line_type: string
          quantity: number
          sku: string | null
          sku_id: string | null
          sort_order: number
          source_bom_id: string | null
          source_bom_item_id: string | null
          source_bom_version: number | null
          tax_rate: number
          unit: string | null
          unit_price: number
        }
        Insert: {
          category?: string | null
          created_at?: string
          description: string
          id?: string
          invoice_id: string
          line_type: string
          quantity?: number
          sku?: string | null
          sku_id?: string | null
          sort_order?: number
          source_bom_id?: string | null
          source_bom_item_id?: string | null
          source_bom_version?: number | null
          tax_rate?: number
          unit?: string | null
          unit_price?: number
        }
        Update: {
          category?: string | null
          created_at?: string
          description?: string
          id?: string
          invoice_id?: string
          line_type?: string
          quantity?: number
          sku?: string | null
          sku_id?: string | null
          sort_order?: number
          source_bom_id?: string | null
          source_bom_item_id?: string | null
          source_bom_version?: number | null
          tax_rate?: number
          unit?: string | null
          unit_price?: number
        }
        Relationships: [
          {
            foreignKeyName: "invoice_line_items_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoice_computed_totals"
            referencedColumns: ["invoice_id"]
          },
          {
            foreignKeyName: "invoice_line_items_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoice_line_items_sku_id_fkey"
            columns: ["sku_id"]
            isOneToOne: false
            referencedRelation: "skus"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoice_line_items_source_bom_id_fkey"
            columns: ["source_bom_id"]
            isOneToOne: false
            referencedRelation: "boms"
            referencedColumns: ["id"]
          },
        ]
      }
      invoice_payments: {
        Row: {
          amount: number
          created_at: string
          created_by: string | null
          id: string
          invoice_id: string
          method: string
          note: string | null
          payment_date: string
          reference: string | null
        }
        Insert: {
          amount: number
          created_at?: string
          created_by?: string | null
          id?: string
          invoice_id: string
          method?: string
          note?: string | null
          payment_date: string
          reference?: string | null
        }
        Update: {
          amount?: number
          created_at?: string
          created_by?: string | null
          id?: string
          invoice_id?: string
          method?: string
          note?: string | null
          payment_date?: string
          reference?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "invoice_payments_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoice_computed_totals"
            referencedColumns: ["invoice_id"]
          },
          {
            foreignKeyName: "invoice_payments_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
        ]
      }
      invoices: {
        Row: {
          amount: number | null
          bom_id: string | null
          bom_version: number | null
          business_snapshot: Json | null
          created_at: string
          created_by: string | null
          currency: string | null
          customer_id: string
          customer_snapshot: Json | null
          due_date: string | null
          finalized_at: string | null
          hosted_invoice_url: string | null
          id: string
          invoice_number: string | null
          invoice_pdf_url: string | null
          is_test: boolean
          issued_at: string | null
          last_emailed_at: string | null
          last_emailed_to: string | null
          last_emailed_type: string | null
          last_public_viewed_at: string | null
          paid_at: string | null
          pdf_url: string | null
          public_token_expires_at: string | null
          public_token_hash: string | null
          quote_id: string | null
          quote_number: string | null
          sent_at: string | null
          status: string | null
          stripe_invoice_id: string | null
          updated_at: string | null
          voided_at: string | null
        }
        Insert: {
          amount?: number | null
          bom_id?: string | null
          bom_version?: number | null
          business_snapshot?: Json | null
          created_at?: string
          created_by?: string | null
          currency?: string | null
          customer_id: string
          customer_snapshot?: Json | null
          due_date?: string | null
          finalized_at?: string | null
          hosted_invoice_url?: string | null
          id?: string
          invoice_number?: string | null
          invoice_pdf_url?: string | null
          is_test?: boolean
          issued_at?: string | null
          last_emailed_at?: string | null
          last_emailed_to?: string | null
          last_emailed_type?: string | null
          last_public_viewed_at?: string | null
          paid_at?: string | null
          pdf_url?: string | null
          public_token_expires_at?: string | null
          public_token_hash?: string | null
          quote_id?: string | null
          quote_number?: string | null
          sent_at?: string | null
          status?: string | null
          stripe_invoice_id?: string | null
          updated_at?: string | null
          voided_at?: string | null
        }
        Update: {
          amount?: number | null
          bom_id?: string | null
          bom_version?: number | null
          business_snapshot?: Json | null
          created_at?: string
          created_by?: string | null
          currency?: string | null
          customer_id?: string
          customer_snapshot?: Json | null
          due_date?: string | null
          finalized_at?: string | null
          hosted_invoice_url?: string | null
          id?: string
          invoice_number?: string | null
          invoice_pdf_url?: string | null
          is_test?: boolean
          issued_at?: string | null
          last_emailed_at?: string | null
          last_emailed_to?: string | null
          last_emailed_type?: string | null
          last_public_viewed_at?: string | null
          paid_at?: string | null
          pdf_url?: string | null
          public_token_expires_at?: string | null
          public_token_hash?: string | null
          quote_id?: string | null
          quote_number?: string | null
          sent_at?: string | null
          status?: string | null
          stripe_invoice_id?: string | null
          updated_at?: string | null
          voided_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "invoices_bom_id_fkey"
            columns: ["bom_id"]
            isOneToOne: false
            referencedRelation: "boms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quote_computed_totals"
            referencedColumns: ["quote_id"]
          },
          {
            foreignKeyName: "invoices_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quotes"
            referencedColumns: ["id"]
          },
        ]
      }
      margin_rules: {
        Row: {
          category_id: string
          created_at: string
          description: string | null
          margin_percent: number
          rounding: number
          updated_at: string
        }
        Insert: {
          category_id: string
          created_at?: string
          description?: string | null
          margin_percent?: number
          rounding?: number
          updated_at?: string
        }
        Update: {
          category_id?: string
          created_at?: string
          description?: string | null
          margin_percent?: number
          rounding?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "margin_rules_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: true
            referencedRelation: "sku_categories"
            referencedColumns: ["id"]
          },
        ]
      }
      model_runs: {
        Row: {
          created_at: string
          customer_id: string
          device_snapshot: Json
          home_id: string | null
          id: string
          inputs_snapshot: Json
          mode: string
          profile_snapshot: Json
          results_summary: Json
          scenario: string
          step_seconds: number
          tariff_snapshot: Json
          timeseries: Json | null
        }
        Insert: {
          created_at?: string
          customer_id: string
          device_snapshot?: Json
          home_id?: string | null
          id?: string
          inputs_snapshot?: Json
          mode: string
          profile_snapshot?: Json
          results_summary?: Json
          scenario: string
          step_seconds?: number
          tariff_snapshot?: Json
          timeseries?: Json | null
        }
        Update: {
          created_at?: string
          customer_id?: string
          device_snapshot?: Json
          home_id?: string | null
          id?: string
          inputs_snapshot?: Json
          mode?: string
          profile_snapshot?: Json
          results_summary?: Json
          scenario?: string
          step_seconds?: number
          tariff_snapshot?: Json
          timeseries?: Json | null
        }
        Relationships: [
          {
            foreignKeyName: "model_runs_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "model_runs_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "model_runs_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
        ]
      }
      quote_emails: {
        Row: {
          body: string
          email_type: string
          id: string
          invoice_id: string | null
          quote_id: string
          recipient_email: string
          sent_at: string
          sent_by: string | null
          subject: string
        }
        Insert: {
          body: string
          email_type: string
          id?: string
          invoice_id?: string | null
          quote_id: string
          recipient_email: string
          sent_at?: string
          sent_by?: string | null
          subject: string
        }
        Update: {
          body?: string
          email_type?: string
          id?: string
          invoice_id?: string | null
          quote_id?: string
          recipient_email?: string
          sent_at?: string
          sent_by?: string | null
          subject?: string
        }
        Relationships: [
          {
            foreignKeyName: "quote_emails_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quote_computed_totals"
            referencedColumns: ["quote_id"]
          },
          {
            foreignKeyName: "quote_emails_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quotes"
            referencedColumns: ["id"]
          },
        ]
      }
      quote_events: {
        Row: {
          actor_email: string | null
          actor_type: string | null
          created_at: string
          event_type: string
          id: string
          metadata: Json | null
          quote_id: string
        }
        Insert: {
          actor_email?: string | null
          actor_type?: string | null
          created_at?: string
          event_type: string
          id?: string
          metadata?: Json | null
          quote_id: string
        }
        Update: {
          actor_email?: string | null
          actor_type?: string | null
          created_at?: string
          event_type?: string
          id?: string
          metadata?: Json | null
          quote_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "quote_events_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quote_computed_totals"
            referencedColumns: ["quote_id"]
          },
          {
            foreignKeyName: "quote_events_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quotes"
            referencedColumns: ["id"]
          },
        ]
      }
      quote_lines: {
        Row: {
          cost_ex_vat_at_time: number | null
          created_at: string
          description: string
          id: string
          original_sku_code: string | null
          original_sku_name: string | null
          pricing_source: string | null
          quantity: number
          quote_id: string
          section: string
          sku_id: string | null
          source_bom_id: string | null
          source_bom_item_id: string | null
          source_bom_version: number | null
          unit_price: number
          unit_price_ex_vat: number | null
          unit_price_inc_vat: number | null
          vat_rate: number | null
        }
        Insert: {
          cost_ex_vat_at_time?: number | null
          created_at?: string
          description: string
          id?: string
          original_sku_code?: string | null
          original_sku_name?: string | null
          pricing_source?: string | null
          quantity?: number
          quote_id: string
          section: string
          sku_id?: string | null
          source_bom_id?: string | null
          source_bom_item_id?: string | null
          source_bom_version?: number | null
          unit_price?: number
          unit_price_ex_vat?: number | null
          unit_price_inc_vat?: number | null
          vat_rate?: number | null
        }
        Update: {
          cost_ex_vat_at_time?: number | null
          created_at?: string
          description?: string
          id?: string
          original_sku_code?: string | null
          original_sku_name?: string | null
          pricing_source?: string | null
          quantity?: number
          quote_id?: string
          section?: string
          sku_id?: string | null
          source_bom_id?: string | null
          source_bom_item_id?: string | null
          source_bom_version?: number | null
          unit_price?: number
          unit_price_ex_vat?: number | null
          unit_price_inc_vat?: number | null
          vat_rate?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "quote_lines_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quote_computed_totals"
            referencedColumns: ["quote_id"]
          },
          {
            foreignKeyName: "quote_lines_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quotes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "quote_lines_sku_id_fkey"
            columns: ["sku_id"]
            isOneToOne: false
            referencedRelation: "skus"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "quote_lines_source_bom_id_fkey"
            columns: ["source_bom_id"]
            isOneToOne: false
            referencedRelation: "boms"
            referencedColumns: ["id"]
          },
        ]
      }
      quote_messages: {
        Row: {
          author_email: string | null
          author_name: string | null
          author_type: string
          body_markdown: string
          created_at: string
          id: string
          quote_id: string
          source: string
        }
        Insert: {
          author_email?: string | null
          author_name?: string | null
          author_type: string
          body_markdown: string
          created_at?: string
          id?: string
          quote_id: string
          source?: string
        }
        Update: {
          author_email?: string | null
          author_name?: string | null
          author_type?: string
          body_markdown?: string
          created_at?: string
          id?: string
          quote_id?: string
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "quote_messages_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quote_computed_totals"
            referencedColumns: ["quote_id"]
          },
          {
            foreignKeyName: "quote_messages_quote_id_fkey"
            columns: ["quote_id"]
            isOneToOne: false
            referencedRelation: "quotes"
            referencedColumns: ["id"]
          },
        ]
      }
      quotes: {
        Row: {
          accept_token_expires_at: string | null
          accept_token_hash: string | null
          accepted_at: string | null
          accepted_by_email: string | null
          accepted_by_name: string | null
          accepted_ip: string | null
          accepted_user_agent: string | null
          bom_id: string | null
          bom_version: number | null
          cancelled_at: string | null
          cancelled_by_user_id: string | null
          created_at: string
          created_by: string | null
          customer_id: string | null
          customer_snapshot: Json | null
          declined_at: string | null
          expires_at: string | null
          id: string
          invoice_due_date: string | null
          invoice_hosted_url: string | null
          invoice_number: string | null
          invoice_pdf_url: string | null
          invoice_status: string | null
          invoice_subtotal: number | null
          invoice_total: number | null
          invoice_vat: number | null
          is_latest: boolean
          is_test: boolean
          last_viewed_at: string | null
          parent_quote_id: string | null
          quote_number: string | null
          sent_at: string | null
          status: string
          status_reason: string | null
          stripe_invoice_id: string | null
          stripe_quote_id: string | null
          stripe_status: string | null
          superseded_at: string | null
          superseded_by_quote_id: string | null
          supersedes_quote_id: string | null
          updated_at: string
          version: number
        }
        Insert: {
          accept_token_expires_at?: string | null
          accept_token_hash?: string | null
          accepted_at?: string | null
          accepted_by_email?: string | null
          accepted_by_name?: string | null
          accepted_ip?: string | null
          accepted_user_agent?: string | null
          bom_id?: string | null
          bom_version?: number | null
          cancelled_at?: string | null
          cancelled_by_user_id?: string | null
          created_at?: string
          created_by?: string | null
          customer_id?: string | null
          customer_snapshot?: Json | null
          declined_at?: string | null
          expires_at?: string | null
          id?: string
          invoice_due_date?: string | null
          invoice_hosted_url?: string | null
          invoice_number?: string | null
          invoice_pdf_url?: string | null
          invoice_status?: string | null
          invoice_subtotal?: number | null
          invoice_total?: number | null
          invoice_vat?: number | null
          is_latest?: boolean
          is_test?: boolean
          last_viewed_at?: string | null
          parent_quote_id?: string | null
          quote_number?: string | null
          sent_at?: string | null
          status?: string
          status_reason?: string | null
          stripe_invoice_id?: string | null
          stripe_quote_id?: string | null
          stripe_status?: string | null
          superseded_at?: string | null
          superseded_by_quote_id?: string | null
          supersedes_quote_id?: string | null
          updated_at?: string
          version?: number
        }
        Update: {
          accept_token_expires_at?: string | null
          accept_token_hash?: string | null
          accepted_at?: string | null
          accepted_by_email?: string | null
          accepted_by_name?: string | null
          accepted_ip?: string | null
          accepted_user_agent?: string | null
          bom_id?: string | null
          bom_version?: number | null
          cancelled_at?: string | null
          cancelled_by_user_id?: string | null
          created_at?: string
          created_by?: string | null
          customer_id?: string | null
          customer_snapshot?: Json | null
          declined_at?: string | null
          expires_at?: string | null
          id?: string
          invoice_due_date?: string | null
          invoice_hosted_url?: string | null
          invoice_number?: string | null
          invoice_pdf_url?: string | null
          invoice_status?: string | null
          invoice_subtotal?: number | null
          invoice_total?: number | null
          invoice_vat?: number | null
          is_latest?: boolean
          is_test?: boolean
          last_viewed_at?: string | null
          parent_quote_id?: string | null
          quote_number?: string | null
          sent_at?: string | null
          status?: string
          status_reason?: string | null
          stripe_invoice_id?: string | null
          stripe_quote_id?: string | null
          stripe_status?: string | null
          superseded_at?: string | null
          superseded_by_quote_id?: string | null
          supersedes_quote_id?: string | null
          updated_at?: string
          version?: number
        }
        Relationships: [
          {
            foreignKeyName: "quotes_bom_id_fkey"
            columns: ["bom_id"]
            isOneToOne: false
            referencedRelation: "boms"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "quotes_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "quotes_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "quotes_parent_quote_id_fkey"
            columns: ["parent_quote_id"]
            isOneToOne: false
            referencedRelation: "quote_computed_totals"
            referencedColumns: ["quote_id"]
          },
          {
            foreignKeyName: "quotes_parent_quote_id_fkey"
            columns: ["parent_quote_id"]
            isOneToOne: false
            referencedRelation: "quotes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "quotes_superseded_by_quote_id_fkey"
            columns: ["superseded_by_quote_id"]
            isOneToOne: false
            referencedRelation: "quote_computed_totals"
            referencedColumns: ["quote_id"]
          },
          {
            foreignKeyName: "quotes_superseded_by_quote_id_fkey"
            columns: ["superseded_by_quote_id"]
            isOneToOne: false
            referencedRelation: "quotes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "quotes_supersedes_quote_id_fkey"
            columns: ["supersedes_quote_id"]
            isOneToOne: false
            referencedRelation: "quote_computed_totals"
            referencedColumns: ["quote_id"]
          },
          {
            foreignKeyName: "quotes_supersedes_quote_id_fkey"
            columns: ["supersedes_quote_id"]
            isOneToOne: false
            referencedRelation: "quotes"
            referencedColumns: ["id"]
          },
        ]
      }
      rate_limits: {
        Row: {
          created_at: string
          endpoint: string
          id: string
          identifier: string
          request_count: number
          window_start: string
        }
        Insert: {
          created_at?: string
          endpoint: string
          id?: string
          identifier: string
          request_count?: number
          window_start?: string
        }
        Update: {
          created_at?: string
          endpoint?: string
          id?: string
          identifier?: string
          request_count?: number
          window_start?: string
        }
        Relationships: []
      }
      sku_categories: {
        Row: {
          created_at: string
          description: string | null
          id: string
          key: string
          name: string
          sort_order: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          key: string
          name: string
          sort_order?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          key?: string
          name?: string
          sort_order?: number
          updated_at?: string
        }
        Relationships: []
      }
      sku_price_history: {
        Row: {
          category: string
          change_reason: string
          changed_at: string
          changed_by: string | null
          cost_ex_vat: number
          effective_margin_percent: number
          effective_rounding_sek: number
          id: string
          margin_override_percent: number | null
          purchase_includes_vat: boolean
          purchase_price: number
          rounding_override_sek: number | null
          rule_margin_percent: number
          rule_rounding_sek: number
          sell_price_ex_vat: number
          sell_price_inc_vat: number
          sku_id: string
          vat_rate: number
        }
        Insert: {
          category: string
          change_reason: string
          changed_at?: string
          changed_by?: string | null
          cost_ex_vat: number
          effective_margin_percent: number
          effective_rounding_sek: number
          id?: string
          margin_override_percent?: number | null
          purchase_includes_vat: boolean
          purchase_price: number
          rounding_override_sek?: number | null
          rule_margin_percent: number
          rule_rounding_sek: number
          sell_price_ex_vat: number
          sell_price_inc_vat: number
          sku_id: string
          vat_rate: number
        }
        Update: {
          category?: string
          change_reason?: string
          changed_at?: string
          changed_by?: string | null
          cost_ex_vat?: number
          effective_margin_percent?: number
          effective_rounding_sek?: number
          id?: string
          margin_override_percent?: number | null
          purchase_includes_vat?: boolean
          purchase_price?: number
          rounding_override_sek?: number | null
          rule_margin_percent?: number
          rule_rounding_sek?: number
          sell_price_ex_vat?: number
          sell_price_inc_vat?: number
          sku_id?: string
          vat_rate?: number
        }
        Relationships: [
          {
            foreignKeyName: "sku_price_history_sku_id_fkey"
            columns: ["sku_id"]
            isOneToOne: false
            referencedRelation: "skus"
            referencedColumns: ["id"]
          },
        ]
      }
      skus: {
        Row: {
          category_id: string
          cost_ex_vat: number | null
          cost_ex_vat_computed: number | null
          created_at: string
          default_margin: number | null
          effective_margin_percent: number | null
          effective_rounding_sek: number | null
          id: string
          image_path: string | null
          is_test: boolean
          margin_override_percent: number | null
          name: string
          notes: string | null
          pricing_updated_at: string | null
          purchase_includes_vat: boolean
          purchase_price: number
          rounding_override_sek: number | null
          sell_price_ex_vat: number | null
          sell_price_inc_vat: number | null
          sku: string
          supplier: string | null
          supplier_url: string | null
          updated_at: string
          vat_rate: number
        }
        Insert: {
          category_id: string
          cost_ex_vat?: number | null
          cost_ex_vat_computed?: number | null
          created_at?: string
          default_margin?: number | null
          effective_margin_percent?: number | null
          effective_rounding_sek?: number | null
          id?: string
          image_path?: string | null
          is_test?: boolean
          margin_override_percent?: number | null
          name: string
          notes?: string | null
          pricing_updated_at?: string | null
          purchase_includes_vat?: boolean
          purchase_price?: number
          rounding_override_sek?: number | null
          sell_price_ex_vat?: number | null
          sell_price_inc_vat?: number | null
          sku: string
          supplier?: string | null
          supplier_url?: string | null
          updated_at?: string
          vat_rate?: number
        }
        Update: {
          category_id?: string
          cost_ex_vat?: number | null
          cost_ex_vat_computed?: number | null
          created_at?: string
          default_margin?: number | null
          effective_margin_percent?: number | null
          effective_rounding_sek?: number | null
          id?: string
          image_path?: string | null
          is_test?: boolean
          margin_override_percent?: number | null
          name?: string
          notes?: string | null
          pricing_updated_at?: string | null
          purchase_includes_vat?: boolean
          purchase_price?: number
          rounding_override_sek?: number | null
          sell_price_ex_vat?: number | null
          sell_price_inc_vat?: number | null
          sku?: string
          supplier?: string | null
          supplier_url?: string | null
          updated_at?: string
          vat_rate?: number
        }
        Relationships: [
          {
            foreignKeyName: "skus_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "sku_categories"
            referencedColumns: ["id"]
          },
        ]
      }
      staff_users: {
        Row: {
          address: string | null
          created_at: string
          email: string | null
          full_name: string | null
          phone: string | null
          role: string
          user_id: string
        }
        Insert: {
          address?: string | null
          created_at?: string
          email?: string | null
          full_name?: string | null
          phone?: string | null
          role?: string
          user_id: string
        }
        Update: {
          address?: string | null
          created_at?: string
          email?: string | null
          full_name?: string | null
          phone?: string | null
          role?: string
          user_id?: string
        }
        Relationships: []
      }
      tariff_instances: {
        Row: {
          created_at: string
          customer_id: string
          energy_price_model: string
          energy_price_sek_per_kwh: number
          fixed_monthly_fee_sek: number
          home_id: string | null
          id: string
          is_active: boolean
          network_price_sek_per_w_month: number
          tariff_rule_id: string | null
          title: string | null
        }
        Insert: {
          created_at?: string
          customer_id: string
          energy_price_model?: string
          energy_price_sek_per_kwh?: number
          fixed_monthly_fee_sek?: number
          home_id?: string | null
          id?: string
          is_active?: boolean
          network_price_sek_per_w_month?: number
          tariff_rule_id?: string | null
          title?: string | null
        }
        Update: {
          created_at?: string
          customer_id?: string
          energy_price_model?: string
          energy_price_sek_per_kwh?: number
          fixed_monthly_fee_sek?: number
          home_id?: string | null
          id?: string
          is_active?: boolean
          network_price_sek_per_w_month?: number
          tariff_rule_id?: string | null
          title?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "tariff_instances_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tariff_instances_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tariff_instances_home_id_fkey"
            columns: ["home_id"]
            isOneToOne: false
            referencedRelation: "homes"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tariff_instances_tariff_rule_id_fkey"
            columns: ["tariff_rule_id"]
            isOneToOne: false
            referencedRelation: "tariff_rules"
            referencedColumns: ["id"]
          },
        ]
      }
      tariff_rules: {
        Row: {
          created_at: string
          effective_from: string | null
          effective_to: string | null
          id: string
          is_active: boolean
          name: string
          params: Json
          provider: string
          rule_type: string
        }
        Insert: {
          created_at?: string
          effective_from?: string | null
          effective_to?: string | null
          id?: string
          is_active?: boolean
          name: string
          params?: Json
          provider: string
          rule_type: string
        }
        Update: {
          created_at?: string
          effective_from?: string | null
          effective_to?: string | null
          id?: string
          is_active?: boolean
          name?: string
          params?: Json
          provider?: string
          rule_type?: string
        }
        Relationships: []
      }
      template_items: {
        Row: {
          created_at: string
          id: string
          quantity: number
          sku_id: string
          template_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          quantity?: number
          sku_id: string
          template_id: string
        }
        Update: {
          created_at?: string
          id?: string
          quantity?: number
          sku_id?: string
          template_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "template_items_sku_id_fkey"
            columns: ["sku_id"]
            isOneToOne: false
            referencedRelation: "skus"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "template_items_template_id_fkey"
            columns: ["template_id"]
            isOneToOne: false
            referencedRelation: "templates"
            referencedColumns: ["id"]
          },
        ]
      }
      templates: {
        Row: {
          created_at: string
          description: string | null
          id: string
          name: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          name: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          name?: string
          updated_at?: string
        }
        Relationships: []
      }
      ticket_attachments: {
        Row: {
          comment_id: string | null
          content_type: string
          created_at: string
          filename: string
          id: string
          size_bytes: number
          storage_path: string
          ticket_id: string
        }
        Insert: {
          comment_id?: string | null
          content_type: string
          created_at?: string
          filename: string
          id?: string
          size_bytes: number
          storage_path: string
          ticket_id: string
        }
        Update: {
          comment_id?: string | null
          content_type?: string
          created_at?: string
          filename?: string
          id?: string
          size_bytes?: number
          storage_path?: string
          ticket_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "ticket_attachments_comment_id_fkey"
            columns: ["comment_id"]
            isOneToOne: false
            referencedRelation: "ticket_comments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "ticket_attachments_ticket_id_fkey"
            columns: ["ticket_id"]
            isOneToOne: false
            referencedRelation: "tickets"
            referencedColumns: ["id"]
          },
        ]
      }
      ticket_comments: {
        Row: {
          author_email: string | null
          author_type: string
          author_user_id: string | null
          body_markdown: string
          created_at: string
          id: string
          source: string
          ticket_id: string
        }
        Insert: {
          author_email?: string | null
          author_type: string
          author_user_id?: string | null
          body_markdown: string
          created_at?: string
          id?: string
          source?: string
          ticket_id: string
        }
        Update: {
          author_email?: string | null
          author_type?: string
          author_user_id?: string | null
          body_markdown?: string
          created_at?: string
          id?: string
          source?: string
          ticket_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "ticket_comments_ticket_id_fkey"
            columns: ["ticket_id"]
            isOneToOne: false
            referencedRelation: "tickets"
            referencedColumns: ["id"]
          },
        ]
      }
      tickets: {
        Row: {
          created_at: string
          created_by: string | null
          customer_id: string
          email_token: string
          id: string
          last_activity_at: string
          status: string
          ticket_number: string
          title: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          created_by?: string | null
          customer_id: string
          email_token?: string
          id?: string
          last_activity_at?: string
          status?: string
          ticket_number?: string
          title: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          customer_id?: string
          email_token?: string
          id?: string
          last_activity_at?: string
          status?: string
          ticket_number?: string
          title?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "tickets_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tickets_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
        ]
      }
      verification_tokens: {
        Row: {
          code: string
          created_at: string
          email: string | null
          expires_at: string
          id: string
          redirect_path: string
          token_hash: string
          type: string
          used_at: string | null
        }
        Insert: {
          code: string
          created_at?: string
          email?: string | null
          expires_at: string
          id?: string
          redirect_path: string
          token_hash: string
          type: string
          used_at?: string | null
        }
        Update: {
          code?: string
          created_at?: string
          email?: string | null
          expires_at?: string
          id?: string
          redirect_path?: string
          token_hash?: string
          type?: string
          used_at?: string | null
        }
        Relationships: []
      }
    }
    Views: {
      customers_with_identity: {
        Row: {
          billing_city: string | null
          billing_email: string | null
          billing_postcode: string | null
          billing_same_as_site: boolean | null
          billing_street: string | null
          contact_email: string | null
          contact_id: string | null
          contact_name: string | null
          contact_phone: string | null
          created_at: string | null
          id: string | null
          is_test: boolean | null
          marketing_opt_out: boolean | null
          marketing_opt_out_at: string | null
          name: string | null
          phone: string | null
          site_city: string | null
          site_postcode: string | null
          site_street: string | null
          unsubscribe_token: string | null
          user_id: string | null
        }
        Relationships: [
          {
            foreignKeyName: "customers_contact_id_fkey"
            columns: ["contact_id"]
            isOneToOne: false
            referencedRelation: "contacts"
            referencedColumns: ["id"]
          },
        ]
      }
      energy_usage_current_readings: {
        Row: {
          consumption_kwh: number
          created_at: string
          customer_id: string
          id: string
          reading_date: string
          reading_kind: string
          source_import_id: string
          updated_at: string
        }
        Relationships: [
          {
            foreignKeyName: "energy_usage_readings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_usage_readings_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers_with_identity"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "energy_usage_readings_source_import_id_fkey"
            columns: ["source_import_id"]
            isOneToOne: false
            referencedRelation: "energy_usage_import_batches"
            referencedColumns: ["id"]
          },
        ]
      }
      bom_fulfillment: {
        Row: {
          bom_group_id: string | null
          bom_quantity: number | null
          invoiced_quantity: number | null
          quoted_quantity: number | null
          remaining_quantity: number | null
          sku_id: string | null
        }
        Relationships: []
      }
      invoice_computed_totals: {
        Row: {
          invoice_id: string | null
          subtotal: number | null
          tax: number | null
          total: number | null
        }
        Relationships: []
      }
      quote_computed_totals: {
        Row: {
          hardware_total: number | null
          labor_total: number | null
          quote_id: string | null
          subtotal_ex_vat: number | null
          total_inc_vat: number | null
          travel_total: number | null
          vat_total: number | null
        }
        Relationships: []
      }
    }
    Functions: {
      acc_ensure_current_periods: { Args: never; Returns: undefined }
      acc_ensure_current_vat_periods: { Args: never; Returns: undefined }
      acc_vat_filing_deadline: {
        Args: { p_quarter: number; p_year: number }
        Returns: string
      }
      allocate_acc_verification_number:
        | { Args: never; Returns: string }
        | { Args: { p_date?: string }; Returns: string }
      allocate_invoice_number: { Args: never; Returns: string }
      can_access_energy_billing_customer: {
        Args: { _customer_id: string }
        Returns: boolean
      }
      can_access_shared_energy_history: { Args: never; Returns: boolean }
      can_access_ticket_storage: {
        Args: { storage_path: string }
        Returns: boolean
      }
      claim_energy_weather_sync: {
        Args: { p_dataset_key: string }
        Returns: boolean
      }
      complete_energy_optimisation_replan: {
        Args: {
          p_captured_at: string
          p_home_id: string
          p_request_id?: string
        }
        Returns: string
      }
      complete_energy_invoice_retry: {
        Args: { p_failure_id: string; p_document?: Json | null; p_line_items?: Json | null }
        Returns: boolean
      }
      finish_energy_invoice_retry: {
        Args: { p_failure_id: string }
        Returns: undefined
      }
      create_energy_billing_document: {
        Args: {
          p_customer_id: string
          p_document: Json
          p_line_items: Json
        }
        Returns: string
      }
      create_energy_declaration: {
        Args: {
          p_customer_id: string
          p_declaration: Json
        }
        Returns: string
      }
      clear_energy_billing_file_paths: {
        Args: {
          p_customer_id: string
          p_document_ids: string[]
        }
        Returns: number
      }
      delete_energy_billing_document: {
        Args: {
          p_customer_id: string
          p_document_id: string
        }
        Returns: string
      }
      delete_energy_parse_failure: {
        Args: {
          p_customer_id: string
          p_failure_id: string
        }
        Returns: string
      }
      delete_energy_usage_import: {
        Args: {
          p_customer_id: string
          p_import_id: string
        }
        Returns: number
      }
      energy_home_matches_customer: {
        Args: { p_customer_id: string; p_home_id: string }
        Returns: boolean
      }
      get_energy_optimisation_device_slots: {
        Args: {
          p_customer_id: string
          p_from: string
          p_home_id: string
          p_to: string
        }
        Returns: {
          device_energy_kwh: Json
          start_ts: string
        }[]
      }
      read_energy_forecast_accuracy: {
        Args: { p_home_id: string; p_known_revision?: string | null }
        Returns: Json
      }
      get_energy_forecast_accuracy: {
        Args: { p_home_id: string }
        Returns: Json
      }
      get_energy_portal_delta: {
        Args: { p_customer_id: string; p_home_id: string; p_known?: Json }
        Returns: Json
      }
      get_energy_optimisation_thermal_slots: {
        Args: {
          p_customer_id: string
          p_from: string
          p_home_id: string
          p_to: string
        }
        Returns: {
          outdoor_temperature_c: number | null
          start_ts: string
          zone_observations: Json
        }[]
      }
      import_energy_usage_readings: {
        Args: {
          p_customer_id: string
          p_file_sha256: string
          p_original_file_name: string
          p_reading_kind: string
          p_readings: Json
        }
        Returns: string
      }
      prune_energy_optimisation_data: {
        Args: { p_home_id: string }
        Returns: undefined
      }
      record_energy_planning_activity: {
        Args: { p_home_id: string; p_customer_id: string; p_activity: Json }
        Returns: undefined
      }
      request_energy_optimisation_replan: {
        Args: { p_home_id: string; p_origin: Json }
        Returns: string
      }
      record_energy_parse_failure: {
        Args: {
          p_customer_id: string
          p_failure: Json
        }
        Returns: string
      }
      revoke_ha_device_token: {
        Args: { p_token_id: string }
        Returns: boolean
      }
      publish_energy_tariff_version: {
        Args: {
          p_calculation_model: string
          p_definition: Json
          p_profile_id: string
          p_revision: string
          p_source_url: string
          p_valid_from: string
        }
        Returns: string
      }
      set_energy_battery_planning: {
        Args: { p_home_id: string; p_included: boolean }
        Returns: Database["public"]["Tables"]["energy_optimisation_home_planning"]["Row"]
      }
      set_energy_device_participation: {
        Args: {
          p_device_id: string
          p_planning_role: string
        }
        Returns: Database["public"]["Tables"]["energy_optimisation_devices"]["Row"]
      }
      get_energy_room_dew_points: {
        Args: { p_home_id: string }
        Returns: Json
      }
      get_energy_room_profile: {
        Args: { p_home_id: string }
        Returns: Json
      }
      get_energy_room_model_scenario: {
        Args: { p_home_id: string; p_room_key: string }
        Returns: Json
      }
      get_energy_room_run_evidence: {
        Args: { p_home_id: string; p_room_key: string }
        Returns: Json
      }
      get_energy_room_run_assessments: {
        Args: { p_home_id: string; p_room_key: string; p_revision: string; p_offset: number; p_limit: number }
        Returns: Json
      }
      get_energy_replan_progress: {
        Args: { p_home_id: string }
        Returns: Json
      }
      get_energy_planning_replay: {
        Args: { p_home_id: string; p_plan_id: string }
        Returns: Json
      }
      get_energy_room_response_evidence: {
        Args: { p_home_id: string; p_room_key: string }
        Returns: Json
      }
      set_energy_room_connections: {
        Args: { p_home_id: string; p_expected_revision: number; p_connections: Json }
        Returns: number
      }
      set_energy_room_comfort_schedule: {
        Args: {
          p_home_id: string
          p_high_temperature_c: number
          p_low_temperature_c: number
          p_off_above_dew_point?: boolean
          p_off_temperature_c: number
          p_room_key: string
          p_weekday_modes: Json
          p_weekend_modes: Json
        }
        Returns: Database["public"]["Tables"]["energy_optimisation_comfort_schedules"]["Row"]
      }
      set_energy_tariff_settings: {
        Args: {
          p_energy_tax_reduced: boolean
          p_export_vat_registered: boolean
          p_grid_area: string
          p_include_vat: boolean
          p_profile_id: string
        }
        Returns: boolean
      }
      verify_energy_weather_sync_token: {
        Args: { p_token: string }
        Returns: boolean
      }
      finalize_local_invoice: {
        Args: { p_app_env: string; p_created_by?: string; p_invoice_id: string }
        Returns: Json
      }
      generate_next_quote_number: { Args: never; Returns: string }
      get_customer_id_for_user: { Args: { _user_id: string }; Returns: string }
      is_admin: { Args: { _user_id: string }; Returns: boolean }
      is_staff: { Args: { _user_id: string }; Returns: boolean }
      is_staff_table_empty: { Args: never; Returns: boolean }
      post_verification_atomic: {
        Args: {
          p_verification_date: string
          p_description: string
          p_period_id: string
          p_source_type: string
          p_source_id: string
          p_lines: Json
          p_invoice_link?: Json
          p_purchase_id?: string
          p_posting_date?: string
        }
        Returns: { verification_id: string; verification_number: string }[]
      }
      set_app_environment: { Args: { env: string }; Returns: undefined }
      sku_compute_pricing: {
        Args: {
          p_category_id: string
          p_margin_override_percent: number
          p_purchase_includes_vat: boolean
          p_purchase_price: number
          p_rounding_override_sek: number
          p_vat_rate: number
        }
        Returns: {
          cost_ex_vat_computed: number
          effective_margin_percent: number
          effective_rounding_sek: number
          rule_margin_percent: number
          rule_rounding_sek: number
          sell_price_ex_vat: number
          sell_price_inc_vat: number
        }[]
      }
      sku_insert_price_history: {
        Args: {
          p_category_id: string
          p_change_reason: string
          p_cost_ex_vat: number
          p_effective_margin_percent: number
          p_effective_rounding_sek: number
          p_margin_override_percent: number
          p_purchase_includes_vat: boolean
          p_purchase_price: number
          p_rounding_override_sek: number
          p_rule_margin_percent: number
          p_rule_rounding_sek: number
          p_sell_price_ex_vat: number
          p_sell_price_inc_vat: number
          p_sku_id: string
          p_vat_rate: number
        }
        Returns: undefined
      }
      update_own_contact_details: {
        Args: { p_email: string; p_name: string; p_phone?: string | null }
        Returns: undefined
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
